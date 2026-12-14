import {
  type AuthoringEffort,
  type AuthoringRoleEntry,
  type AuthoringSetupStyle,
  type AuthoringSidecar,
  CAP_DECIDER_EFFORT,
  CAP_DECIDER_KEY,
  CAP_DECISION_KEY,
  type CapDeciderEntry,
  canonicalModelId,
  type DetectedHarness,
  EFFORT_LEVELS,
  FAST_CAPABLE,
  type HarnessDefinition,
  isHarnessId,
  isModelName,
  MODEL_ID_REQUIRED,
  MOST_CAPABLE,
  type ReviewEscalationTrigger,
  type ReviewLoopSettings,
  RUNNING_HARNESS,
  resolveReviewLoop,
} from "./authoring.ts";

// The onboarding questions for authoring and review preferences (design
// section 5.1). Pure planning functions decide which questions apply and with
// which choices; `collectAuthoringAnswers` runs them through a prompter and
// returns the sidecar to save. Display names come from agents/harnesses.json
// or detection, so nothing here names a harness.

export interface AuthoringChoice {
  description: string;
  label: string;
  recommended: boolean;
  value: string;
}

export interface AuthoringPrompter {
  choose: (
    question: string,
    choices: readonly { description: string; label: string; value: string }[],
    defaultValue: string
  ) => Promise<string>;
  input?: (question: string) => Promise<string>;
  present?: (message: string) => void;
}

export interface AuthoringOnboardingContext {
  definitions: HarnessDefinition[];
  detected: DetectedHarness[];
  // The harness list a Simple Changelogs sidecar already records, if any.
  prefill: { harnesses: string[]; path: string } | null;
  runningHarness: string | null;
  setupStyle: AuthoringSetupStyle;
}

export const AUTHORING_QUESTIONS = {
  agents: "Which coding agents do you use? Choose one:",
  capDecider: "Which agent should make the call? Choose one:",
  capDeciderEffort: "Which effort should that model use? Choose one:",
  capDeciderModel: (agent: string) =>
    `Which model in ${agent} should decide? Name its model ID.`,
  capDecision:
    "When reviews reach the round cap, who should decide what to do next? Choose one:",
  editAgents:
    "Which agents should I record? List their ids or names, separated by commas.",
  effort: (agent: string) =>
    `Which effort should that model use in ${agent}? Choose one:`,
  escalation:
    "After a review finds problems, how should later reviews of that change run? Choose one:",
  loopChecks:
    "When review rounds keep finding problems, when should the agent stop and check with you? Choose one:",
  model: (agent: string, purpose: string) =>
    `In ${agent}, which model should ${purpose}? Choose one:`,
  modelName: (agent: string) => `Which model in ${agent}? Name it.`,
  prefill: (names: string) =>
    `Simple Changelogs already lists your agents: ${names}. Use the same list here? Choose one:`,
  reviewAgent: "Which agent should review? Choose one:",
  reviewEffort:
    "Which effort should the first review of a change use? Choose one:",
  reviewer: "Who should perform independent reviews? Choose one:",
  reviewModel: (agent: string) => `Which model in ${agent} should review?`,
} as const;

export const AUTHORING_PREFERENCE_NOTE =
  "This is a preference, not a permission. The agent still asks before launching another tool for the first time, and every proposal and review is signed by the model that actually wrote it.";

export const CAP_DECISION_NOTE =
  "This chooses who makes the call at the round cap. It grants no push, merge, deploy or migration authority and never skips a review. You see the decision and the reason before merge.";

export const PROPOSALS_PURPOSE =
  "write proposal descriptions and merge messages";
export const REVIEW_PURPOSE = "review";

/** The display name for a harness id: the data file's name, else the id. */
export const harnessLabel = (
  id: string,
  definitions: readonly HarnessDefinition[]
): string => definitions.find((definition) => definition.id === id)?.name ?? id;

/** Known ids in data-file order, then unknown ids alphabetically. */
export const orderHarnessIds = (
  ids: readonly string[],
  definitions: readonly HarnessDefinition[]
): string[] => {
  const unique = [...new Set(ids)];
  const known = definitions
    .map((definition) => definition.id)
    .filter((id) => unique.includes(id));
  const unknown = unique
    .filter((id) => !known.includes(id))
    .sort((left, right) => left.localeCompare(right));
  return [...known, ...unknown];
};

const namesOf = (
  ids: readonly string[],
  definitions: readonly HarnessDefinition[]
): string => ids.map((id) => harnessLabel(id, definitions)).join(", ");

/**
 * Question A. Option 3 is omitted when nothing is detected beyond the running
 * harness (option 1 then names only it) and when the running harness is
 * unknown; with nothing detected, only "Edit the list" is offered.
 */
export const agentListChoices = (
  context: Pick<
    AuthoringOnboardingContext,
    "definitions" | "detected" | "runningHarness"
  >
): AuthoringChoice[] => {
  const detectedIds = context.detected.map((harness) => harness.id);
  const choices: AuthoringChoice[] = [];
  if (detectedIds.length > 0) {
    choices.push({
      description: "Record these; the next question asks about each.",
      label: `The ones I found: ${namesOf(detectedIds, context.definitions)}`,
      recommended: true,
      value: "found",
    });
  }
  choices.push({
    description: "Add or remove agents by name, for tools I did not detect.",
    label: "Edit the list",
    recommended: detectedIds.length === 0,
    value: "edit",
  });
  const beyondRunning = detectedIds.some((id) => id !== context.runningHarness);
  if (context.runningHarness && beyondRunning) {
    choices.push({
      description: "Record just this one.",
      label: "Only the agent running now",
      recommended: false,
      value: "running",
    });
  }
  return choices;
};

/** Question B for one harness and one purpose. */
export const modelChoices = (agent: string): AuthoringChoice[] => [
  {
    description: `Records the most capable model ${agent} reports, at xhigh effort.`,
    label: "The most capable model available, at xhigh effort",
    recommended: true,
    value: "most-capable",
  },
  {
    description: "Name it, then choose an effort (xhigh by default).",
    label: "A specific model",
    recommended: false,
    value: "specific",
  },
  {
    description: `Records nothing to delegate to in ${agent}; whatever model is running writes, with no delegation.`,
    label: "Do not guide this",
    recommended: false,
    value: "none",
  },
];

const EFFORT_DESCRIPTIONS: Record<AuthoringEffort, string> = {
  high: "Careful work at moderate cost.",
  low: "The fastest and cheapest setting.",
  max: "The slowest and most expensive setting, for when every change must get the longest deliberation.",
  medium: "A balance of speed and care.",
  xhigh: "The most careful setting short of max.",
};

/** Efforts with `xhigh` recommended; `max` is offered with its cost, never pre-selected. */
export const effortChoices = (
  recommended: AuthoringEffort = "xhigh"
): AuthoringChoice[] =>
  EFFORT_LEVELS.map((effort) => ({
    description: EFFORT_DESCRIPTIONS[effort],
    label: effort,
    recommended: effort === recommended,
    value: effort,
  }));

/**
 * A first review's effort, with `high` recommended: the review loop starts
 * there and escalates when a review finds real problems.
 */
export const reviewEffortChoices = (): AuthoringChoice[] =>
  effortChoices("high");

const concreteModels = (
  sidecar: Pick<AuthoringSidecar, "harnesses" | "roles">
) =>
  new Set(
    [
      ...Object.values(sidecar.harnesses).map((entry) => entry?.model),
      ...Object.values(sidecar.roles).map((entry) => entry?.model),
    ].filter(
      (model): model is string =>
        typeof model === "string" && model !== MOST_CAPABLE
    )
  );

/**
 * The 5.1.3 trigger. Two or more detected harnesses ask in every setup style,
 * run-only included, whatever was selected in Question A. Otherwise the
 * questions are asked in Customize and the walkthrough, or when a second
 * model name was recorded across roles; recommended setup records nothing.
 */
export const asksReviewQuestions = (input: {
  answers: Pick<AuthoringSidecar, "harnesses" | "roles">;
  detectedCount: number;
  setupStyle: AuthoringSetupStyle;
}): boolean =>
  input.detectedCount >= 2 ||
  input.setupStyle === "customize" ||
  input.setupStyle === "walkthrough" ||
  concreteModels(input.answers).size >= 2;

/**
 * Question R1. Option 1 needs two or more recorded harnesses; option 2 needs
 * an identified running harness (its id binds the model). Options 1 and 2
 * record an adversarial review; option 3 does not.
 */
export const reviewerChoices = (input: {
  recordedHarnesses: readonly string[];
  runningHarness: string | null;
}): AuthoringChoice[] => {
  const multiple = new Set(input.recordedHarnesses).size >= 2;
  const choices: AuthoringChoice[] = [];
  if (multiple) {
    choices.push({
      description:
        "Reviews come from an agent other than the one that wrote the change.",
      label:
        "A different agent (Recommended when more than one agent is recorded)",
      recommended: true,
      value: "different-agent",
    });
  }
  if (input.runningHarness) {
    choices.push({
      description:
        "Name a model other than the author's. This covers one model shipping and another reviewing inside a single agent; a separate session of the author's own model is an independent reviewer too, under Any independent reviewer.",
      label: "A different model in the same agent (Recommended otherwise)",
      recommended: !multiple,
      value: "different-model",
    });
  }
  choices.push({
    description:
      "A separate session of the same model counts, as it does today.",
    label: "Any independent reviewer",
    recommended: choices.length === 0,
    value: "any",
  });
  return choices;
};

/**
 * Question R2 candidates: every recorded harness except the author's (the
 * proposals role's target; with an unknown running harness nothing is
 * excluded), known ids in data-file order, then unknown ids alphabetically.
 * The first is recommended; a single candidate skips the question.
 */
export const reviewAgentCandidates = (input: {
  authorHarness: string | null;
  definitions: readonly HarnessDefinition[];
  recordedHarnesses: readonly string[];
}): AuthoringChoice[] =>
  orderHarnessIds(
    input.recordedHarnesses.filter((id) => id !== input.authorHarness),
    input.definitions
  ).map((id, index) => {
    const label = harnessLabel(id, input.definitions);
    return {
      description: `Reviews run in ${label} with the model recorded for it.`,
      label,
      recommended: index === 0,
      value: id,
    };
  });

/**
 * Question R3': under "A different model in the same agent", the named review
 * model must differ from the model recorded for the running harness (absent
 * means the most capable model), since that choice records model diversity.
 * The same model is not self-review, which is the same agent instance; it is
 * what "Any independent reviewer" records. Returns the reason to ask again,
 * or null when the name is acceptable.
 */
export const reviewModelProblem = (
  name: string,
  recorded: AuthoringSidecar["harnesses"][string] | undefined
): string | null => {
  if (!isModelName(name)) {
    return "Name a model of 1 to 120 characters without control characters.";
  }
  const authorModel = recorded?.model ?? MOST_CAPABLE;
  const sentinel = name.trim().toLowerCase() === MOST_CAPABLE;
  // The gate's own comparison: model IDs, compared exactly, so onboarding
  // never saves a reviewer the gate cannot tell apart from the author.
  const reviewId = sentinel ? MOST_CAPABLE : canonicalModelId(name);
  if (reviewId === null) {
    return `That is not a model ID. ${MODEL_ID_REQUIRED}`;
  }
  const authorId =
    authorModel === MOST_CAPABLE ? MOST_CAPABLE : canonicalModelId(authorModel);
  if (authorId === null) {
    return `The model recorded for this agent, ${authorModel}, is not a model ID, so a different reviewer cannot be confirmed; record the agent's model ID first.`;
  }
  // The same model is never refused as self-review: a separate session of it
  // is independent. This choice asks for a different model, so the same one
  // belongs under "Any independent reviewer" instead.
  return reviewId === authorId
    ? "That is the model recorded for this agent, and this choice asks for a different model. A separate session of the same model is still an independent reviewer: name a different model here, or choose Any independent reviewer for that."
    : null;
};

/** Question R4: an effort floor after findings; `max` is never offered. */
export const escalationChoices = (): AuthoringChoice[] => [
  {
    description:
      "A change whose review found blocking or should-fix problems gets the most careful review short of max from then on; findings that are only nits keep the first effort.",
    label: "At xhigh, after blocking or should-fix findings",
    recommended: true,
    value: "xhigh",
  },
  {
    description: "Any finding, even a nit, raises later reviews to xhigh.",
    label: "At xhigh, after any finding",
    recommended: false,
    value: "xhigh-any",
  },
  {
    description: "No escalation.",
    label: "Same effort as before",
    recommended: false,
    value: "same",
  },
];

/**
 * Question R5: when a review loop that keeps finding problems stops to ask,
 * worded for the findings R4 chose to escalate on.
 */
export const loopCheckChoices = (
  escalateOn: ReviewEscalationTrigger = "blocking-or-should-fix"
): AuthoringChoice[] => [
  {
    description: `Two rounds in a row with ${escalateOn === "any" ? "findings" : "blocking or should-fix findings"} make the agent question the approach before fixing again; four rounds after the first such finding without a clean review reach the round cap, where the next question chooses who decides whether to keep fixing, ship with the findings filed as issues, or change the design.`,
    label: "After 2 rounds in a row, or 4 more without a clean review",
    recommended: true,
    value: "recommended",
  },
  {
    description:
      "The agent keeps fixing and reviewing until a review is clean, without stopping to check.",
    label: "Never; review until clean",
    recommended: false,
    value: "never",
  },
];

/**
 * The round-cap decision question, asked after R5 when its answer keeps a
 * round cap. Option 1 recommends, from the recorded agents: with two or
 * more, one other than the author's (another vendor's model is least likely
 * to share the author's blind spots); with one, that agent as a separate
 * instance, which may be the author's model family (independence is per
 * instance); at `fast-capable` and `medium`. With no agent identified only
 * options 2 and 3 are offered.
 */
export const capDecisionChoices = (input: {
  authorHarness: string | null;
  definitions: readonly HarnessDefinition[];
  recordedHarnesses: readonly string[];
}): AuthoringChoice[] => {
  const agents = orderHarnessIds(input.recordedHarnesses, input.definitions);
  const decider =
    agents.length >= 2
      ? agents.find((id) => id !== input.authorHarness)
      : agents[0];
  const choices: AuthoringChoice[] = [];
  if (decider !== undefined) {
    const name = harnessLabel(decider, input.definitions);
    choices.push({
      description: `${name}, a fast model at medium effort, decides by the rubric, records the decision, and the run continues; you see it before merge and can override it.${
        agents.length >= 2
          ? " Another agent's model is the least likely to share the author's blind spots."
          : " It may be the same model family as the author, which is allowed: a separate instance is independent."
      }`,
      label: "A fast model decides, then tells you",
      recommended: true,
      value: `decide:${decider}`,
    });
  }
  choices.push(
    {
      description:
        "The agent stops at the round cap and asks you whether to ship with the open findings filed as issues, change the design, or keep reviewing, as it does today.",
      label: "Ask me every time",
      recommended: false,
      value: "ask",
    },
    {
      description:
        "Name the agent, the model ID, and the effort (medium recommended) that should decide.",
      label: "A specific model",
      recommended: false,
      value: "specific",
    }
  );
  return choices;
};

const capDecisionExtensions = (
  decider: CapDeciderEntry | null
): Record<string, unknown> =>
  decider === null
    ? { [CAP_DECISION_KEY]: "ask" }
    : {
        [CAP_DECIDER_KEY]: {
          effort: decider.effort ?? CAP_DECIDER_EFFORT,
          harness: decider.harness,
          model: decider.model,
        },
        [CAP_DECISION_KEY]: "decide",
      };

/**
 * The model ID for a specific decider, asked until it is one (three tries):
 * a display name or an effort label is asked again, as the reviewer
 * question does. Null when none was given.
 */
const askDeciderModel = async (
  prompter: AuthoringPrompter,
  agent: string,
  attemptsLeft: number
): Promise<string | null> => {
  if (attemptsLeft === 0) {
    return null;
  }
  const name = await askName(
    prompter,
    AUTHORING_QUESTIONS.capDeciderModel(agent)
  );
  if (name !== null && canonicalModelId(name) !== null) {
    return name;
  }
  prompter.present?.(
    name === null
      ? "A model ID is required."
      : `That is not a model ID. ${MODEL_ID_REQUIRED}`
  );
  return askDeciderModel(prompter, agent, attemptsLeft - 1);
};

/**
 * Asks the round-cap question and returns the extensions to record: under
 * "A fast model decides", capDecision `decide` and the recommended
 * capDecider; under "Ask me every time", capDecision `ask`; under "A
 * specific model", the named agent, model ID and effort. Null when a
 * specific model was chosen and none was named: the question stays pending.
 */
export const askCapDecision = async (
  prompter: AuthoringPrompter,
  input: {
    authorHarness: string | null;
    definitions: readonly HarnessDefinition[];
    recordedHarnesses: readonly string[];
  }
): Promise<Record<string, unknown> | null> => {
  const choice = await ask(
    prompter,
    AUTHORING_QUESTIONS.capDecision,
    capDecisionChoices(input)
  );
  prompter.present?.(CAP_DECISION_NOTE);
  if (choice === "ask") {
    return capDecisionExtensions(null);
  }
  if (choice.startsWith("decide:")) {
    return capDecisionExtensions({
      effort: CAP_DECIDER_EFFORT,
      harness: choice.slice("decide:".length),
      model: FAST_CAPABLE,
    });
  }
  const agents = orderHarnessIds(input.recordedHarnesses, input.definitions);
  const candidates = agents.map((id, index) => ({
    description: `The decision runs in ${harnessLabel(id, input.definitions)}, in an instance that wrote none of the change.`,
    label: harnessLabel(id, input.definitions),
    recommended: index === 0,
    value: id,
  }));
  let harness = agents[0] ?? null;
  if (candidates.length > 1) {
    harness = await ask(prompter, AUTHORING_QUESTIONS.capDecider, candidates);
  } else if (harness === null) {
    const named = await askName(prompter, AUTHORING_QUESTIONS.editAgents);
    const id = named ? parseAgentList(named, input.definitions)[0] : undefined;
    harness = isHarnessId(id) && id !== RUNNING_HARNESS ? id : null;
  }
  if (harness === null) {
    return null;
  }
  const model = await askDeciderModel(
    prompter,
    harnessLabel(harness, input.definitions),
    3
  );
  if (model === null) {
    return null;
  }
  const effort = (await ask(
    prompter,
    AUTHORING_QUESTIONS.capDeciderEffort,
    effortChoices(CAP_DECIDER_EFFORT)
  )) as AuthoringEffort;
  return capDecisionExtensions({ effort, harness, model });
};

// The review loop answers as sidecar settings: the recommended answers are
// the defaults and record nothing, which keeps the file readable by
// runtimes before 0.31.0.
const reviewLoopAnswer = (
  escalation: string,
  checks: string
): ReviewLoopSettings | undefined => {
  const loop: ReviewLoopSettings = {
    ...(escalation === "xhigh-any" ? { escalateOn: "any" as const } : {}),
    ...(checks === "never" ? { convergenceRounds: null, roundCap: null } : {}),
  };
  return Object.keys(loop).length > 0 ? loop : undefined;
};

/** The recommended answer: every listed harness at most-capable, xhigh. */
export const recommendedAuthoringAnswer = (
  harnesses: readonly string[]
): AuthoringSidecar => ({
  harnesses: Object.fromEntries(
    harnesses.map((id) => [id, { effort: "xhigh", model: MOST_CAPABLE }])
  ),
  roles: { proposals: { harness: RUNNING_HARNESS } },
  schemaVersion: 1,
});

const labelled = (choice: AuthoringChoice) => ({
  description: choice.description,
  label:
    choice.recommended && !choice.label.includes("(Recommended")
      ? `${choice.label} (Recommended)`
      : choice.label,
  value: choice.value,
});

const ask = async (
  prompter: AuthoringPrompter,
  question: string,
  choices: AuthoringChoice[]
): Promise<string> => {
  const fallback =
    choices.find((choice) => choice.recommended)?.value ??
    choices[0]?.value ??
    "";
  const answer = await prompter.choose(
    question,
    choices.map(labelled),
    fallback
  );
  return choices.some((choice) => choice.value === answer) ? answer : fallback;
};

const askName = async (
  prompter: AuthoringPrompter,
  question: string
): Promise<string | null> => {
  if (!prompter.input) {
    return null;
  }
  const name = (await prompter.input(question)).trim();
  return name.length > 0 ? name : null;
};

const parseAgentList = (
  text: string,
  definitions: readonly HarnessDefinition[]
): string[] =>
  text
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map(
      (item) =>
        definitions.find(
          (definition) =>
            definition.id === item.toLowerCase() ||
            definition.name.toLowerCase() === item.toLowerCase()
        )?.id ?? item.toLowerCase()
    );

const selectAgents = async (
  context: AuthoringOnboardingContext,
  prompter: AuthoringPrompter
): Promise<string[]> => {
  const detectedIds = context.detected.map((harness) => harness.id);
  const edit = async () => {
    const answer = await askName(prompter, AUTHORING_QUESTIONS.editAgents);
    return answer ? parseAgentList(answer, context.definitions) : detectedIds;
  };
  if (context.prefill) {
    const names = namesOf(context.prefill.harnesses, context.definitions);
    const reuse = await ask(prompter, AUTHORING_QUESTIONS.prefill(names), [
      {
        description:
          "Reuse the list; the next questions ask only about proposals and reviews.",
        label: "Yes",
        recommended: true,
        value: "yes",
      },
      {
        description: "Add or remove agents.",
        label: "Edit the list",
        recommended: false,
        value: "edit",
      },
    ]);
    return reuse === "yes" ? [...context.prefill.harnesses] : edit();
  }
  const choice = await ask(
    prompter,
    AUTHORING_QUESTIONS.agents,
    agentListChoices(context)
  );
  if (choice === "running" && context.runningHarness) {
    return [context.runningHarness];
  }
  return choice === "found" ? detectedIds : edit();
};

const askModel = async (
  prompter: AuthoringPrompter,
  agent: string,
  purpose: string
): Promise<AuthoringSidecar["harnesses"][string]> => {
  const choice = await ask(
    prompter,
    AUTHORING_QUESTIONS.model(agent, purpose),
    modelChoices(agent)
  );
  if (choice === "none") {
    return null;
  }
  const name =
    choice === "specific"
      ? await askName(prompter, AUTHORING_QUESTIONS.modelName(agent))
      : null;
  if (!(name && isModelName(name))) {
    return { effort: "xhigh", model: MOST_CAPABLE };
  }
  const effort = (await ask(
    prompter,
    AUTHORING_QUESTIONS.effort(agent),
    effortChoices()
  )) as AuthoringEffort;
  return { effort, model: name };
};

// Prompts run one after another; each answer can shape the next question.
const sequentially = <T, R>(
  items: readonly T[],
  run: (item: T) => Promise<R>
): Promise<R[]> =>
  items.reduce<Promise<R[]>>(
    async (previous, item) => [...(await previous), await run(item)],
    Promise.resolve([])
  );

const askDifferentAgent = async (
  context: AuthoringOnboardingContext,
  prompter: AuthoringPrompter,
  answer: AuthoringSidecar
): Promise<AuthoringRoleEntry> => {
  const candidates = reviewAgentCandidates({
    authorHarness: context.runningHarness,
    definitions: context.definitions,
    recordedHarnesses: Object.keys(answer.harnesses),
  });
  const target =
    candidates.length === 1
      ? (candidates[0]?.value ?? RUNNING_HARNESS)
      : await ask(prompter, AUTHORING_QUESTIONS.reviewAgent, candidates);
  if (!Object.hasOwn(answer.harnesses, target)) {
    answer.harnesses[target] = await askModel(
      prompter,
      harnessLabel(target, context.definitions),
      REVIEW_PURPOSE
    );
  }
  return { adversarial: true, harness: target };
};

// Asks for the review model until it differs from the author's (three tries).
const askReviewModelName = async (
  prompter: AuthoringPrompter,
  agent: string,
  recorded: AuthoringSidecar["harnesses"][string] | undefined,
  attemptsLeft: number
): Promise<string | null> => {
  if (attemptsLeft === 0) {
    return null;
  }
  const name = await askName(prompter, AUTHORING_QUESTIONS.reviewModel(agent));
  const problem =
    name === null
      ? "A model name is required."
      : reviewModelProblem(name, recorded);
  if (!problem) {
    return name;
  }
  prompter.present?.(problem);
  return askReviewModelName(prompter, agent, recorded, attemptsLeft - 1);
};

const askDifferentModel = async (
  context: AuthoringOnboardingContext,
  prompter: AuthoringPrompter,
  answer: AuthoringSidecar
): Promise<AuthoringRoleEntry | null> => {
  const running = context.runningHarness;
  if (!running) {
    return null;
  }
  const agent = harnessLabel(running, context.definitions);
  const model = await askReviewModelName(
    prompter,
    agent,
    answer.harnesses[running],
    3
  );
  if (model === null) {
    return null;
  }
  const effort = (await ask(
    prompter,
    AUTHORING_QUESTIONS.effort(agent),
    reviewEffortChoices()
  )) as AuthoringEffort;
  return { adversarial: true, effort, harness: running, model };
};

const ANY_REVIEWER: AuthoringRoleEntry = {
  adversarial: false,
  harness: RUNNING_HARNESS,
};

export const REVIEW_QUESTION_WAITS =
  "Fewer than two agents are recorded and the running agent is not identified, so a different reviewer cannot be chosen yet; the review question waits until another agent is recorded or the running agent is identified.";

// Asks R1 and its follow-ups. A different-model choice that never yields an
// acceptable name goes back to R1, so only an explicit "Any independent
// reviewer" records a non-adversarial review; after three rounds without an
// answer nothing is recorded and the question stays pending. R1 is asked only
// with two or more options (design 5.1.3): with one recorded agent and no
// identified running agent only "Any independent reviewer" remains, and
// recording it would silence the question for good in the one state where an
// adversarial setup cannot be expressed, so nothing is asked or recorded and
// the question stays pending until another agent is recorded.
const askReview = async (
  context: AuthoringOnboardingContext,
  prompter: AuthoringPrompter,
  answer: AuthoringSidecar,
  roundsLeft = 3
): Promise<AuthoringRoleEntry | null> => {
  if (roundsLeft === 0) {
    return null;
  }
  const choices = reviewerChoices({
    recordedHarnesses: Object.keys(answer.harnesses),
    runningHarness: context.runningHarness,
  });
  if (choices.length < 2) {
    prompter.present?.(REVIEW_QUESTION_WAITS);
    return null;
  }
  const reviewer = await ask(prompter, AUTHORING_QUESTIONS.reviewer, choices);
  let role: AuthoringRoleEntry | null = ANY_REVIEWER;
  if (reviewer === "different-agent") {
    role = await askDifferentAgent(context, prompter, answer);
  } else if (reviewer !== "any") {
    role = await askDifferentModel(context, prompter, answer);
  }
  if (!role) {
    prompter.present?.(
      "No different reviewer model was named; choose again, or pick Any independent reviewer."
    );
    return askReview(context, prompter, answer, roundsLeft - 1);
  }
  return askReviewLoop(context, prompter, answer, role);
};

// The review loop questions every reviewer choice shares: the first review's
// effort (unless the model question already asked it), R4, R5, and, when R5
// keeps a round cap, who decides at it.
const askReviewLoop = async (
  context: AuthoringOnboardingContext,
  prompter: AuthoringPrompter,
  answer: AuthoringSidecar,
  role: AuthoringRoleEntry
): Promise<AuthoringRoleEntry> => {
  const effort =
    role.effort ??
    ((await ask(
      prompter,
      AUTHORING_QUESTIONS.reviewEffort,
      reviewEffortChoices()
    )) as AuthoringEffort);
  const escalation = await ask(
    prompter,
    AUTHORING_QUESTIONS.escalation,
    escalationChoices()
  );
  const checks = await ask(
    prompter,
    AUTHORING_QUESTIONS.loopChecks,
    loopCheckChoices(
      escalation === "xhigh-any" ? "any" : "blocking-or-should-fix"
    )
  );
  const reviewLoop = reviewLoopAnswer(escalation, checks);
  const extensions =
    checks === "never"
      ? null
      : await askCapDecision(prompter, {
          authorHarness: context.runningHarness,
          definitions: context.definitions,
          recordedHarnesses: Object.keys(answer.harnesses),
        });
  return {
    ...role,
    effort,
    escalateOnFindings: escalation === "same" ? null : "xhigh",
    ...(extensions ? { extensions } : {}),
    ...(reviewLoop ? { reviewLoop } : {}),
  };
};

/**
 * Runs the authoring questions for one setup. Recommended and run-only setup
 * record the default for every detected harness without asking the model
 * questions; Customize and the walkthrough ask Question A and one model
 * question per selected harness. The review questions follow their own
 * trigger. Returns the sidecar to save (run-only callers save nothing).
 */
export const collectAuthoringAnswers = async (
  context: AuthoringOnboardingContext,
  prompter: AuthoringPrompter
): Promise<AuthoringSidecar> => {
  const customize =
    context.setupStyle === "customize" || context.setupStyle === "walkthrough";
  let answer = recommendedAuthoringAnswer(
    context.detected.map((harness) => harness.id)
  );
  if (customize) {
    prompter.present?.(
      "Simple Changes can hand proposal writing and reviews to a specific model, but only inside the coding agents you actually use."
    );
    const agents = orderHarnessIds(
      await selectAgents(context, prompter),
      context.definitions
    );
    const models = await sequentially(agents, (id) =>
      askModel(
        prompter,
        harnessLabel(id, context.definitions),
        PROPOSALS_PURPOSE
      )
    );
    const harnesses: AuthoringSidecar["harnesses"] = Object.fromEntries(
      agents.map((id, index) => [id, models[index] ?? null])
    );
    answer = { ...answer, harnesses };
  }
  if (
    asksReviewQuestions({
      answers: answer,
      detectedCount: context.detected.length,
      setupStyle: context.setupStyle,
    })
  ) {
    prompter.present?.(
      "A review from a different agent catches what the author's own model tends to miss, and self-review is never counted as independent."
    );
    const review = await askReview(context, prompter, answer);
    if (review) {
      answer.roles.review = review;
    }
  }
  prompter.present?.(AUTHORING_PREFERENCE_NOTE);
  return answer;
};

const describeEntry = (
  entry: AuthoringSidecar["harnesses"][string] | undefined
): string => {
  if (entry === null) {
    return "not guided";
  }
  const model =
    !entry || entry.model === MOST_CAPABLE
      ? "the most capable model"
      : entry.model;
  return `${model} at ${entry?.effort ?? "xhigh"}`;
};

/** One receipt line per role, in plain language. */
// The escalation and stop-check sentences of the setup summary.
// Who decides at the round cap, as the receipt says it; null under `ask`.
const capDeciderSummary = (
  review: AuthoringRoleEntry,
  definitions: readonly HarnessDefinition[]
): string | null => {
  const extensions = review.extensions ?? {};
  const decider = extensions[CAP_DECIDER_KEY] as CapDeciderEntry | undefined;
  if (extensions[CAP_DECISION_KEY] !== "decide" || decider === undefined) {
    return null;
  }
  const agent = harnessLabel(decider.harness, definitions);
  const effort = decider.effort ?? CAP_DECIDER_EFFORT;
  return decider.model === FAST_CAPABLE
    ? `${agent}, a fast model at ${effort} effort,`
    : `${decider.model} at ${effort} in ${agent}`;
};

const reviewLoopSummary = (
  review: AuthoringRoleEntry,
  definitions: readonly HarnessDefinition[]
): { checks: string; floor: string } => {
  const loop = resolveReviewLoop(review.reviewLoop);
  const any = loop.escalateOn === "any";
  const decider = capDeciderSummary(review, definitions);
  const capSummary = (cap: number) =>
    decider
      ? `has ${decider} decide what to do next when ${cap} rounds after the first such finding pass without a clean review, then tells you`
      : `asks you when ${cap} rounds after the first such finding pass without a clean review`;
  const floor = review.escalateOnFindings
    ? ` After ${any ? "any finding" : "blocking or should-fix findings"}, later reviews run at least at ${review.escalateOnFindings}.`
    : "";
  const stops = [
    ...(loop.convergenceRounds === null
      ? []
      : [
          `questions the approach after ${loop.convergenceRounds} rounds in a row with ${any ? "findings" : "blocking or should-fix findings"}`,
        ]),
    ...(loop.roundCap === null ? [] : [capSummary(loop.roundCap)]),
  ];
  return {
    checks:
      stops.length === 0
        ? " Reviews repeat until clean without stopping to check."
        : ` The agent ${stops.join(" and ")}.`,
    floor,
  };
};

export const renderAuthoringSummary = (
  answer: AuthoringSidecar,
  definitions: readonly HarnessDefinition[]
): string => {
  const agents = orderHarnessIds(Object.keys(answer.harnesses), definitions);
  const lines = [
    agents.length > 0
      ? `Proposal text: written in the running agent by ${agents
          .map(
            (id) =>
              `${harnessLabel(id, definitions)}: ${describeEntry(answer.harnesses[id])}`
          )
          .join("; ")}.`
      : "Proposal text: the running agent's most capable model at xhigh.",
  ];
  const { review } = answer.roles;
  if (review) {
    const effort = review.effort ? ` at ${review.effort}` : "";
    let reviewer = `any independent reviewer${effort}, as today`;
    if (review.adversarial && review.model) {
      reviewer = `${review.model}${effort} in ${harnessLabel(review.harness, definitions)}, never the author's model`;
    } else if (review.adversarial) {
      reviewer = `${harnessLabel(review.harness, definitions)}${effort}, an agent other than the author's`;
    }
    const { checks, floor } = reviewLoopSummary(review, definitions);
    lines.push(`Independent reviews: ${reviewer}.${floor}${checks}`);
  }
  lines.push(AUTHORING_PREFERENCE_NOTE);
  return lines.join("\n");
};

/**
 * Question R1 as an update-notice required answer, for existing
 * repositories whose review question is pending. Detection triggers it; its
 * options follow the onboarding rules for the agents recorded when it is
 * answered: those in the sidecars once the models question is answered, or,
 * while that is pending and asked first, the recommended answer to it (every
 * detected agent). Null when fewer than two answers are possible here (one
 * recorded agent and no identified running agent): there is nothing to
 * choose until the owner records another agent. The answer is recorded with
 * `setup --authoring`.
 */
export const authoringReviewNoticeQuestion = (input: {
  definitions: readonly HarnessDefinition[];
  detected: readonly DetectedHarness[];
  modelsPending: boolean;
  recordedHarnesses: readonly string[];
  runningHarness: string | null;
}): {
  choices: AuthoringChoice[];
  id: string;
  question: string;
  reason: string;
  setting: string;
} | null => {
  const choices = reviewerChoices({
    recordedHarnesses: input.modelsPending
      ? input.detected.map((harness) => harness.id)
      : input.recordedHarnesses,
    runningHarness: input.runningHarness,
  });
  if (choices.length < 2) {
    return null;
  }
  return {
    choices,
    id: "authoring-review",
    question: AUTHORING_QUESTIONS.reviewer,
    reason: `More than one coding agent was detected (${namesOf(
      orderHarnessIds(
        input.detected.map((harness) => harness.id),
        input.definitions
      ),
      input.definitions
    )}), so reviews can come from a different agent than the one that wrote the change. A review from a different agent catches what the author's own model tends to miss.`,
    setting: "roles.review in the authoring sidecar (setup --authoring)",
  };
};

/**
 * The round-cap question as an existing user's required answer: printed by
 * `initialize` as `authoringCapDecisionQuestion` while a valid sidecar's
 * review role keeps a round cap and records no capDecision. Until it is
 * answered the setting stays `ask`. The answer is recorded with `setup
 * --authoring`, whose answer replaces the whole sidecar, so it carries the
 * current sidecar with the review role's two extensions members added.
 */
export const authoringCapDecisionNoticeQuestion = (input: {
  authorHarness: string | null;
  definitions: readonly HarnessDefinition[];
  recordedHarnesses: readonly string[];
}): {
  choices: AuthoringChoice[];
  id: string;
  question: string;
  reason: string;
  setting: string;
} => ({
  choices: capDecisionChoices(input),
  id: "authoring-cap-decision",
  question: AUTHORING_QUESTIONS.capDecision,
  reason: `Your review settings keep a round cap. A fresh agent can now make the call there by a fixed rubric instead of stopping to ask you every time; until you answer, the agent keeps asking you at the cap. ${CAP_DECISION_NOTE}`,
  setting:
    "roles.review.extensions.capDecision and capDecider in the authoring sidecar (setup --authoring with the whole current sidecar)",
});
