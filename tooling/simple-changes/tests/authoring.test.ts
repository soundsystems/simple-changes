import {
  afterEach,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
// biome-ignore lint/performance/noNamespaceImport: spyOn must patch the namespace the sidecar writer's named imports read.
import * as fs from "node:fs";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "bun";
import {
  type AuthoringFileState,
  type AuthoringSidecar,
  authoringPaths,
  authoringQuestionState,
  canonicalModelId,
  changelogsHarnessPrefill,
  changelogsPersonalAuthoringPath,
  detectHarnesses,
  type HarnessDefinition,
  loadHarnessDefinitions,
  MODEL_ID_ALIASES,
  packagedHarnessDataPath,
  parseAuthoringAnswer,
  parseAuthoringRequest,
  REVIEW_LOOP_DEFAULTS,
  readAuthoringFile,
  resolveAuthoringRole,
  resolveRepositoryAuthoring,
  resolveRequestedRole,
  validateAuthoringSidecar,
  writeAuthoringSidecar,
} from "../../../skills/simple-changes/scripts/lib/authoring.ts";
import { recommendedAuthoringAnswer } from "../../../skills/simple-changes/scripts/lib/authoring-onboarding.ts";
import { RESPELLED } from "../../../skills/simple-changes/scripts/lib/extensions.ts";
import { captureInventory } from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import { resolveReviewer } from "../../../skills/simple-changes/scripts/lib/review-ledger.ts";
import { createTestRepository, git, type TestRepository } from "./helpers.ts";

// Authoring preferences (design sections 2, 3, 5.1.4 and 6.3) for Simple
// Changes: the sidecar validator, detection, resolution with provenance, the
// per-question truth table, the standalone writer, and the initialize fields.
// Detection uses neutral fixture ids so the test machine never matters.

setDefaultTimeout(60_000);
const repositoryRoot = resolve(import.meta.dir, "../../..");
const cliPath = resolve(
  repositoryRoot,
  "skills/simple-changes/scripts/simple-changes.ts"
);
const decoder = new TextDecoder();
let repositories: TestRepository[] = [];
let scratch: string[] = [];

afterEach(() => {
  for (const repository of repositories) {
    repository.cleanup();
  }
  for (const directory of scratch) {
    rmSync(directory, { force: true, recursive: true });
  }
  repositories = [];
  scratch = [];
});

const temporary = (label: string): string => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), `authoring-${label}-`)));
  scratch.push(path);
  return path;
};

const DEFINITIONS: HarnessDefinition[] = [
  {
    homeRoots: [".alpha"],
    id: "alpha-agent",
    name: "Alpha Agent",
    sessionEnv: ["ALPHA_SESSION_ID"],
  },
  {
    homeRoots: [".beta"],
    id: "beta-agent",
    name: "Beta Agent",
    sessionEnv: ["BETA_THREAD_ID"],
  },
  { homeRoots: [".gamma"], id: "gamma", name: "Gamma", sessionEnv: [] },
];

const dataFile = (): string => {
  const path = join(temporary("data"), "harnesses.json");
  writeFileSync(
    path,
    `${JSON.stringify({
      harnesses: Object.fromEntries(
        DEFINITIONS.map(({ id, ...rest }) => [id, rest])
      ),
      schemaVersion: 1,
    })}\n`
  );
  return path;
};

const AUTHORING_FIELD = /authoring|reviewLedger|review-ledger|harnesses/u;
const EMPTY: AuthoringSidecar = { harnesses: {}, roles: {}, schemaVersion: 1 };

const sidecar = (
  harnesses: AuthoringSidecar["harnesses"],
  roles: AuthoringSidecar["roles"] = {}
): AuthoringSidecar => ({ harnesses, roles, schemaVersion: 1 });

// Untyped on purpose: the table holds invalid sidecars too.
const loose = (
  harnesses: Record<string, unknown>,
  roles: Record<string, unknown> = {}
): Record<string, unknown> => ({ harnesses, roles, schemaVersion: 1 });

const VALIDATION_TABLE: { name: string; valid: boolean; value: unknown }[] = [
  { name: "empty", valid: true, value: EMPTY },
  {
    name: "cross-harness review",
    valid: true,
    value: loose(
      { "alpha-agent": { effort: "xhigh", model: "most-capable" } },
      {
        proposals: { harness: "running" },
        review: {
          adversarial: true,
          escalateOnFindings: "xhigh",
          harness: "beta-agent",
        },
      }
    ),
  },
  {
    name: "same harness, different model",
    valid: true,
    value: loose(
      { "alpha-agent": { model: "author-model" } },
      {
        review: {
          adversarial: true,
          effort: "max",
          harness: "alpha-agent",
          model: "review-model",
        },
      }
    ),
  },
  {
    name: "unknown valid id and a null entry",
    valid: true,
    value: loose({ gamma: null, "house-agent-9": { model: "x" } }),
  },
  {
    name: "escalation null",
    valid: true,
    value: loose(
      {},
      { review: { escalateOnFindings: null, harness: "running" } }
    ),
  },
  {
    name: "a full review loop",
    valid: true,
    value: loose(
      {},
      {
        review: {
          harness: "running",
          reviewLoop: { convergenceRounds: 3, escalateOn: "any", roundCap: 6 },
        },
      }
    ),
  },
  {
    name: "a review loop with its checks off",
    valid: true,
    value: loose(
      {},
      {
        review: {
          harness: "running",
          reviewLoop: { convergenceRounds: null, roundCap: null },
        },
      }
    ),
  },
  {
    name: "an empty review loop",
    valid: true,
    value: loose({}, { review: { harness: "running", reviewLoop: {} } }),
  },
  {
    name: "a review loop on proposals",
    valid: false,
    value: loose(
      {},
      { proposals: { harness: "running", reviewLoop: { escalateOn: "any" } } }
    ),
  },
  {
    name: "an unknown escalation trigger",
    valid: false,
    value: loose(
      {},
      { review: { harness: "running", reviewLoop: { escalateOn: "nit" } } }
    ),
  },
  {
    name: "a zero convergence check",
    valid: false,
    value: loose(
      {},
      { review: { harness: "running", reviewLoop: { convergenceRounds: 0 } } }
    ),
  },
  {
    name: "a round cap past the limit",
    valid: false,
    value: loose(
      {},
      { review: { harness: "running", reviewLoop: { roundCap: 21 } } }
    ),
  },
  {
    name: "a fractional round cap",
    valid: false,
    value: loose(
      {},
      { review: { harness: "running", reviewLoop: { roundCap: 2.5 } } }
    ),
  },
  {
    name: "an unknown review loop key",
    valid: false,
    value: loose(
      {},
      { review: { harness: "running", reviewLoop: { rounds: 2 } } }
    ),
  },
  {
    name: "role-level model with running",
    valid: false,
    value: loose({}, { review: { harness: "running", model: "x" } }),
  },
  {
    name: "escalation to max",
    valid: false,
    value: loose(
      {},
      { review: { escalateOnFindings: "max", harness: "gamma" } }
    ),
  },
  {
    name: "adversarial on proposals",
    valid: false,
    value: loose({}, { proposals: { adversarial: true, harness: "running" } }),
  },
  {
    name: "a Simple Changelogs role",
    valid: false,
    value: loose({}, { "release-notes": { harness: "running" } }),
  },
  {
    name: "invalid id key",
    valid: false,
    value: loose({ "Upper Case": { model: "x" } }),
  },
  {
    name: "nested unknown key",
    valid: false,
    value: loose({ gamma: { command: "x", model: "y" } }),
  },
  {
    name: "model with a control character",
    valid: false,
    value: loose({ gamma: { model: "a\u0007b" } }),
  },
  {
    name: "unknown effort",
    valid: false,
    value: loose({ gamma: { effort: "turbo", model: "y" } }),
  },
  {
    name: "a harness id spelled like an inherited property",
    valid: true,
    value: loose({ constructor: { model: "x" } }),
  },
  {
    name: "a malformed entry under an inherited property name",
    valid: false,
    value: loose({ constructor: { extra: true, model: 42 } }),
  },
  {
    name: "extensions on each role",
    valid: true,
    value: loose(
      {},
      {
        proposals: {
          extensions: { future: { list: [1, null, "kept"] } },
          harness: "running",
        },
        review: { extensions: {}, harness: "running" },
      }
    ),
  },
  ...[[], null, "kept", 1].map((extensions) => ({
    name: `role extensions of ${JSON.stringify(extensions)}`,
    valid: false,
    value: loose({}, { review: { extensions, harness: "running" } }),
  })),
  {
    name: "an unknown role key beside extensions",
    valid: false,
    value: loose(
      {},
      { review: { extensions: {}, graded: 1, harness: "running" } }
    ),
  },
  {
    name: "extensions on the sidecar",
    valid: false,
    value: { ...EMPTY, extensions: {} },
  },
  {
    name: "extensions in an agent entry",
    valid: false,
    value: loose({ gamma: { extensions: {}, model: "y" } }),
  },
  {
    name: "extensions in a review loop",
    valid: false,
    value: loose(
      {},
      { review: { harness: "running", reviewLoop: { extensions: {} } } }
    ),
  },
  { name: "unknown top-level key", valid: false, value: { ...EMPTY, x: 1 } },
  {
    name: "schema version 2",
    valid: false,
    value: { ...EMPTY, schemaVersion: 2 },
  },
];

describe("authoring sidecar validation", () => {
  test("accepts and rejects the 6.3 table, and the schema agrees on values", () => {
    for (const { name, valid, value } of VALIDATION_TABLE) {
      expect({
        name,
        valid: validateAuthoringSidecar(value).value !== undefined,
      }).toEqual({
        name,
        valid,
      });
    }
    expect(
      validateAuthoringSidecar(
        loose(
          { gamma: { command: "x", model: "y" } },
          {
            review: { harness: "running", model: "x" },
          }
        )
      ).errors
    ).toEqual([
      'roles.review.model requires a concrete harness id, never "running"',
      "harnesses.gamma.command is not allowed",
    ]);
    // The packaged schema validates values; object keys are the validator's.
    const schemaValid = (value: unknown): boolean => {
      const schema = JSON.parse(
        readFileSync(
          resolve(
            repositoryRoot,
            "skills/simple-changes/evals/schemas/authoring.schema.json"
          ),
          "utf8"
        )
      ) as Record<string, unknown>;
      return schemaAccepts(schema, value);
    };
    for (const { name, valid, value } of VALIDATION_TABLE) {
      expect({ name, valid: schemaValid(value) }).toEqual({ name, valid });
    }
  });
});

describe("authoring extensions", () => {
  const HINT =
    "is not allowed (a newer Simple Changes may have written it; update this runtime)";

  test("an unknown role key names a newer runtime, other unknown keys do not, and a Simple Changelogs role has no extensions", () => {
    expect(
      validateAuthoringSidecar(
        loose(
          { gamma: { command: "x", model: "y" } },
          {
            proposals: { extensions: [], harness: "running" },
            review: { graded: true, harness: "running" },
          }
        )
      ).errors
    ).toEqual([
      "roles.proposals.extensions must be an object",
      `roles.review.graded ${HINT}`,
      "harnesses.gamma.command is not allowed",
    ]);
    expect(validateAuthoringSidecar({ ...EMPTY, graded: true }).errors).toEqual(
      ["sidecar.graded is not allowed"]
    );
    expect(
      validateAuthoringSidecar(
        loose({}, { "release-notes": { extensions: {}, harness: "running" } }),
        "simple-changelogs"
      ).errors
    ).toEqual(["roles.release-notes.extensions is not allowed"]);
  });

  // An answer a newer runtime could pass, as literal text spelled and
  // indented exactly as Simple Changes writes JSON: an exponent, escapes,
  // a raw non-ASCII character, and names that are inherited properties.
  const LITERAL_ANSWER = [
    "{",
    '  "harnesses": {',
    '    "alpha-agent": {',
    '      "effort": "high",',
    '      "model": "alpha-model"',
    "    }",
    "  },",
    '  "roles": {',
    '    "proposals": {',
    '      "extensions": {',
    '        "__proto__": {',
    '          "polluted": true',
    "        },",
    '        "constructor": "kept",',
    '        "future": 1e+21,',
    '        "nested": {',
    '          "list": [',
    "            1.5,",
    "            null,",
    '            "é \\"q\\" \\\\ \\u0001",',
    "            []",
    "          ],",
    '          "empty": {}',
    "        }",
    "      },",
    '      "harness": "running"',
    "    },",
    '    "review": {',
    '      "adversarial": true,',
    '      "escalateOnFindings": "xhigh",',
    '      "extensions": {},',
    '      "harness": "alpha-agent",',
    '      "reviewLoop": {',
    '        "roundCap": 3',
    "      }",
    "    }",
    "  },",
    '  "schemaVersion": 1',
    "}",
    "",
  ].join("\n");
  // The same answer on one line, the way a command line passes it.
  const compact = (text: string): string =>
    text.replace(/"(?:[^"\\]|\\.)*"|\s+/gsu, (token) =>
      token.startsWith('"') ? token : ""
    );

  test("an answer's literal extensions are written byte for byte, never read, and a fresh answer writes none", () => {
    const directory = temporary("extensions");
    const path = join(directory, "authoring.json");
    // A fresh answer, as setup records it, carries no extensions.
    const fresh = recommendedAuthoringAnswer(["alpha-agent", "beta-agent"]);
    expect(writeAuthoringSidecar(path, fresh, true).written).toBe(true);
    expect(readFileSync(path, "utf8")).not.toContain('"extensions"');
    // The literal answer, inline, on one line, or from a file, is written as
    // exactly that text.
    const answerFile = join(directory, "answer.json");
    writeFileSync(answerFile, LITERAL_ANSWER);
    for (const text of [
      LITERAL_ANSWER,
      compact(LITERAL_ANSWER),
      `@${answerFile}`,
    ]) {
      rmSync(path, { force: true });
      const answer = parseAuthoringAnswer(text);
      expect(writeAuthoringSidecar(path, answer, true).written).toBe(true);
      expect(readFileSync(path, "utf8")).toBe(LITERAL_ANSWER);
    }
    const read = readAuthoringFile(path);
    expect(read.state).toBe("valid");
    expect(read.value?.roles.proposals?.extensions?.future).toBe(1e21);
    // Writing back what was read changes nothing on disk.
    expect(writeAuthoringSidecar(path, read.value, true).written).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(LITERAL_ANSWER);
    // Resolution reads the same roles with and without them.
    const extended = read.value as AuthoringSidecar;
    const plain = structuredClone(extended);
    for (const role of Object.values(plain.roles)) {
      Reflect.deleteProperty(role, "extensions");
    }
    const at = (value: AuthoringSidecar) => [
      { layer: "repository" as const, path, value },
    ];
    for (const role of ["proposals", "review"] as const) {
      expect(resolveAuthoringRole(role, at(extended), "alpha-agent")).toEqual(
        resolveAuthoringRole(role, at(plain), "alpha-agent")
      );
    }
  });

  test("an answer, request or sidecar file whose extensions would be respelled is refused, and the file is never replaced", () => {
    const respelled: [string, string][] = [
      ["an integer past 2^53", '"future": 9007199254740993'],
      ["an overflowing number", '"future": 1e400'],
      ["a trailing zero", '"future": 1.0'],
      ["negative zero", '"future": -0'],
      ["an optional escape", '"future": "\\u0061"'],
      ["integer-like keys out of order", '"future": {"2": "two", "1": "one"}'],
      ["a repeated key", '"future": 1, "future": 2'],
    ];
    const directory = temporary("respelled");
    const refusal = (parse: () => unknown): string => {
      try {
        parse();
      } catch (error) {
        return (error as Error).message;
      }
      return "accepted";
    };
    for (const [name, member] of respelled) {
      const text = LITERAL_ANSWER.replace('"future": 1e+21', member);
      expect(text).not.toBe(LITERAL_ANSWER);
      const file = join(directory, "answer.json");
      writeFileSync(file, text);
      for (const answer of [text, `@${file}`]) {
        expect({
          name,
          refusal: refusal(() => parseAuthoringAnswer(answer)),
        }).toEqual({
          name,
          refusal: expect.stringContaining(
            `--authoring holds extensions ${RESPELLED}, so they would not be kept exactly`
          ),
        });
      }
      expect({
        name,
        refusal: refusal(() => parseAuthoringRequest(text)),
      }).toEqual({
        name,
        refusal: expect.stringContaining(
          `--authoring-request holds extensions ${RESPELLED}`
        ),
      });
      // The same text as a saved sidecar is malformed, so it hands out no
      // value to write back, and no answer replaces it.
      const saved = join(directory, "authoring.json");
      writeFileSync(saved, text);
      expect({ name, read: readAuthoringFile(saved) }).toEqual({
        name,
        read: {
          errors: [
            `${saved} holds extensions ${RESPELLED}, so they could not be kept exactly; write it as JSON.stringify writes JSON`,
          ],
          path: saved,
          state: "malformed",
        },
      });
      expect({
        name,
        refusal: refusal(() =>
          writeAuthoringSidecar(saved, JSON.parse(text), true)
        ),
      }).toEqual({
        name,
        refusal: expect.stringContaining(`Refusing to overwrite ${saved}`),
      });
      expect(readFileSync(saved, "utf8")).toBe(text);
    }
    // A byte that is not valid UTF-8 would come back as U+FFFD.
    const [head, tail] = LITERAL_ANSWER.split('"future": 1e+21');
    const invalid = Buffer.concat([
      Buffer.from(`${head}"future": "a`),
      Buffer.from([0xff]),
      Buffer.from(`b"${tail}`),
    ]);
    const invalidFile = join(directory, "invalid.json");
    writeFileSync(invalidFile, invalid);
    expect(readAuthoringFile(invalidFile)).toMatchObject({
      errors: [
        `${invalidFile} holds extensions ${RESPELLED}, so they could not be kept exactly; write it as JSON.stringify writes JSON`,
      ],
      state: "malformed",
    });
    expect(
      refusal(() =>
        writeAuthoringSidecar(invalidFile, JSON.parse(invalid.toString()), true)
      )
    ).toContain(`Refusing to overwrite ${invalidFile}`);
    expect(readFileSync(invalidFile).equals(invalid)).toBe(true);
    expect(refusal(() => parseAuthoringAnswer(`@${invalidFile}`))).toContain(
      `--authoring holds extensions ${RESPELLED}`
    );
    // Other spacing loses nothing, so such a sidecar reads.
    const spaced = join(directory, "spaced.json");
    writeFileSync(spaced, LITERAL_ANSWER.replaceAll("  ", "    "));
    expect(readAuthoringFile(spaced).state).toBe("valid");
    // Without extensions, other spellings are accepted as before.
    const plain =
      '{"harnesses":{},"roles":{"review":{"harness":"\\u0072unning","reviewLoop":{"roundCap":3.0}}},"schemaVersion":1}';
    expect(parseAuthoringAnswer(plain)).toEqual({
      harnesses: {},
      roles: { review: { harness: "running", reviewLoop: { roundCap: 3 } } },
      schemaVersion: 1,
    });
    const plainFile = join(directory, "plain.json");
    writeFileSync(plainFile, plain);
    expect(readAuthoringFile(plainFile).state).toBe("valid");
    writeFileSync(
      plainFile,
      Buffer.concat([
        Buffer.from('{"harnesses":{"gamma":{"model":"m'),
        Buffer.from([0xff]),
        Buffer.from('"}},"roles":{},"schemaVersion":1}'),
      ])
    );
    expect(readAuthoringFile(plainFile).state).toBe("valid");
  });
});

// A compact evaluator for the authoring schema's keywords.
const schemaAccepts = (
  root: Record<string, unknown>,
  value: unknown,
  schema: Record<string, unknown> = root
): boolean => {
  const isObject = (candidate: unknown): candidate is Record<string, unknown> =>
    typeof candidate === "object" &&
    candidate !== null &&
    !Array.isArray(candidate);
  if (typeof schema.$ref === "string") {
    const target = schema.$ref
      .slice(2)
      .split("/")
      .reduce<unknown>(
        (node, part) => (isObject(node) ? node[part] : undefined),
        root
      );
    return schemaAccepts(root, value, target as Record<string, unknown>);
  }
  const checks: boolean[] = [];
  if ("const" in schema) {
    checks.push(value === schema.const);
  }
  if (Array.isArray(schema.enum)) {
    checks.push(schema.enum.includes(value));
  }
  if (schema.type === "object") {
    checks.push(isObject(value));
  }
  if (schema.type === "string") {
    checks.push(typeof value === "string");
  }
  if (schema.type === "boolean") {
    checks.push(typeof value === "boolean");
  }
  if (schema.type === "null") {
    checks.push(value === null);
  }
  if (Array.isArray(schema.anyOf)) {
    checks.push(
      schema.anyOf.some((branch) =>
        schemaAccepts(root, value, branch as Record<string, unknown>)
      )
    );
  }
  if (typeof value === "string") {
    const characters = [...value].length;
    if (typeof schema.minLength === "number") {
      checks.push(characters >= schema.minLength);
    }
    if (typeof schema.maxLength === "number") {
      checks.push(characters <= schema.maxLength);
    }
    if (typeof schema.pattern === "string") {
      checks.push(new RegExp(schema.pattern, "u").test(value));
    }
  }
  if (isObject(value)) {
    if (isObject(schema.propertyNames)) {
      for (const key of Object.keys(value)) {
        checks.push(schemaAccepts(root, key, schema.propertyNames));
      }
    }
    const properties = (schema.properties ?? {}) as Record<string, unknown>;
    for (const key of (schema.required as string[] | undefined) ?? []) {
      checks.push(Object.hasOwn(value, key));
    }
    for (const [key, item] of Object.entries(value)) {
      const nested = Object.hasOwn(properties, key)
        ? properties[key]
        : schema.additionalProperties;
      if (nested === false) {
        checks.push(false);
      } else if (isObject(nested)) {
        checks.push(schemaAccepts(root, item, nested));
      }
    }
    if (
      isObject(schema.if) &&
      isObject(schema.then) &&
      schemaAccepts(root, value, schema.if)
    ) {
      checks.push(schemaAccepts(root, value, schema.then));
    }
  }
  return checks.every(Boolean);
};

const layer = (name: "personal" | "repository", value: AuthoringSidecar) => ({
  layer: name,
  path: `/${name}/authoring.json`,
  value,
});

describe("authoring resolution", () => {
  test("replaces roles and harness entries whole and reports provenance", () => {
    const personal = layer(
      "personal",
      sidecar(
        {
          "alpha-agent": { effort: "high", model: "personal-alpha" },
          "beta-agent": { model: "personal-beta" },
        },
        {
          review: {
            adversarial: true,
            escalateOnFindings: "xhigh",
            harness: "beta-agent",
          },
        }
      )
    );
    const repository = layer(
      "repository",
      sidecar(
        { "beta-agent": { model: "repo-beta" } },
        {
          proposals: { effort: "medium", harness: "running" },
        }
      )
    );
    const proposals = resolveAuthoringRole(
      "proposals",
      [repository, personal],
      "alpha-agent"
    );
    expect(proposals.effective).toMatchObject({
      effort: "medium",
      harness: "alpha-agent",
      model: "personal-alpha",
      status: "resolved",
    });
    expect(proposals.source).toEqual({
      adversarial: "repository",
      effort: "repository",
      escalateOnFindings: "repository",
      harness: "repository",
      model: "personal",
      path: "/repository/authoring.json",
      reviewLoop: "default",
    });
    // The repository entry for beta-agent replaces the personal one whole.
    const review = resolveAuthoringRole(
      "review",
      [repository, personal],
      "alpha-agent"
    );
    expect(review.effective).toEqual({
      adversarial: true,
      effort: "xhigh",
      escalateOnFindings: "xhigh",
      harness: "beta-agent",
      model: "repo-beta",
      reviewLoop: REVIEW_LOOP_DEFAULTS,
      status: "resolved",
    });
    expect(review.source).toEqual({
      adversarial: "personal",
      effort: "default",
      escalateOnFindings: "personal",
      harness: "personal",
      model: "repository",
      path: "/repository/authoring.json",
      reviewLoop: "default",
    });
    // The same sidecars read from another running harness.
    expect(
      resolveAuthoringRole("proposals", [repository, personal], "beta-agent")
        .effective
    ).toMatchObject({ harness: "beta-agent", model: "repo-beta" });
    // An empty repository sidecar over a populated personal one defines nothing.
    expect(
      resolveAuthoringRole(
        "review",
        [layer("repository", EMPTY), personal],
        "alpha-agent"
      ).effective
    ).toMatchObject({ harness: "beta-agent", model: "personal-beta" });
  });

  test("a role-level model and effort win over the target's entry", () => {
    expect(
      resolveAuthoringRole(
        "review",
        [
          layer(
            "personal",
            sidecar(
              { "beta-agent": { effort: "low", model: "entry-model" } },
              {
                review: {
                  adversarial: true,
                  effort: "max",
                  harness: "beta-agent",
                  model: "role-model",
                },
              }
            )
          ),
        ],
        "alpha-agent"
      ).effective
    ).toMatchObject({ effort: "max", model: "role-model", status: "resolved" });
  });

  test("handles null entries, unknown ids, and an unknown running harness", () => {
    expect(
      resolveAuthoringRole(
        "review",
        [
          layer(
            "repository",
            sidecar({ gamma: null }, { review: { harness: "gamma" } })
          ),
        ],
        "alpha-agent"
      ).effective
    ).toMatchObject({ harness: "gamma", status: "no-delegation" });
    expect(
      resolveAuthoringRole(
        "review",
        [
          layer(
            "repository",
            sidecar({}, { review: { harness: "house-agent" } })
          ),
        ],
        null
      ).effective
    ).toMatchObject({
      effort: "xhigh",
      harness: "house-agent",
      model: "most-capable",
      status: "most-capable",
    });
    expect(resolveAuthoringRole("proposals", [], null).effective).toMatchObject(
      {
        harness: "unknown",
        status: "unresolved",
      }
    );
  });
});

describe("the review loop settings", () => {
  test("an absent field is the recommended value, and the role names its layer", () => {
    const unset = resolveAuthoringRole(
      "review",
      [layer("repository", sidecar({}, { review: { harness: "running" } }))],
      "alpha-agent"
    );
    expect(unset.effective.reviewLoop).toEqual({
      convergenceRounds: 2,
      escalateOn: "blocking-or-should-fix",
      roundCap: 4,
    });
    expect(unset.source.reviewLoop).toBe("default");
    const partial = resolveAuthoringRole(
      "review",
      [
        layer(
          "repository",
          sidecar(
            {},
            {
              review: {
                harness: "running",
                reviewLoop: { escalateOn: "any", roundCap: null },
              },
            }
          )
        ),
      ],
      "alpha-agent"
    );
    expect(partial.effective.reviewLoop).toEqual({
      convergenceRounds: 2,
      escalateOn: "any",
      roundCap: null,
    });
    expect(partial.source.reviewLoop).toBe("repository");
  });

  test("a request only tightens the review loop", () => {
    const saved = layer(
      "repository",
      sidecar(
        {},
        {
          review: {
            harness: "running",
            reviewLoop: { convergenceRounds: 3, roundCap: null },
          },
        }
      )
    );
    const request = (reviewLoop: Record<string, unknown>) =>
      resolveRequestedRole(
        "review",
        [saved],
        sidecar({}, {
          review: { harness: "running", reviewLoop },
        } as AuthoringSidecar["roles"]),
        "alpha-agent"
      );
    // A smaller threshold, a cap where there was none, and "any" all tighten.
    const tighter = request({
      convergenceRounds: 5,
      escalateOn: "any",
      roundCap: 4,
    });
    expect(tighter.effective.reviewLoop).toEqual({
      convergenceRounds: 3,
      escalateOn: "any",
      roundCap: 4,
    });
    expect(tighter.source.reviewLoop).toBe("request");
    // Turning a check off or raising it never loosens the saved loop.
    const looser = request({ convergenceRounds: null, roundCap: 20 });
    expect(looser.effective.reviewLoop).toEqual({
      convergenceRounds: 3,
      escalateOn: "blocking-or-should-fix",
      roundCap: 20,
    });
    // Only the cap, which the saved loop left unset, tightened.
    expect(looser.source.reviewLoop).toBe("request");
    const none = request({ convergenceRounds: null, roundCap: null });
    expect(none.effective.reviewLoop).toEqual({
      convergenceRounds: 3,
      escalateOn: "blocking-or-should-fix",
      roundCap: null,
    });
    expect(none.source.reviewLoop).toBe("repository");
    // A request that names no loop, or only one of its fields, keeps the
    // saved value of every field it leaves out.
    const omitted = resolveRequestedRole(
      "review",
      [saved],
      sidecar({}, { review: { effort: "high", harness: "running" } }),
      "alpha-agent"
    );
    expect(omitted.effective.reviewLoop).toEqual({
      convergenceRounds: 3,
      escalateOn: "blocking-or-should-fix",
      roundCap: null,
    });
    expect(omitted.source.reviewLoop).toBe("repository");
    expect(request({ escalateOn: "any" }).effective.reviewLoop).toEqual({
      convergenceRounds: 3,
      escalateOn: "any",
      roundCap: null,
    });
  });
});

describe("the request layer", () => {
  test("applies the request on top and only tightens the review gate", () => {
    const repository = layer(
      "repository",
      sidecar(
        { "alpha-agent": { model: "repo-alpha" } },
        {
          review: {
            adversarial: false,
            escalateOnFindings: "high",
            harness: "alpha-agent",
          },
        }
      )
    );
    // The request supplies the role and a harness entry like any layer.
    const tightened = resolveRequestedRole(
      "review",
      [repository],
      sidecar(
        { "beta-agent": { effort: "high", model: "request-beta" } },
        {
          review: {
            adversarial: true,
            escalateOnFindings: "xhigh",
            harness: "beta-agent",
          },
        }
      ),
      "alpha-agent"
    );
    expect(tightened.effective).toEqual({
      adversarial: true,
      effort: "high",
      escalateOnFindings: "xhigh",
      harness: "beta-agent",
      model: "request-beta",
      reviewLoop: REVIEW_LOOP_DEFAULTS,
      status: "resolved",
    });
    expect(tightened.source).toEqual({
      adversarial: "request",
      effort: "request",
      escalateOnFindings: "request",
      harness: "request",
      model: "request",
      path: null,
      reviewLoop: "default",
    });
    // A request never loosens: a saved adversarial review and floor stay in
    // force, with their own layer, while the rest of the role is replaced.
    const saved = layer(
      "repository",
      sidecar(
        {},
        {
          review: {
            adversarial: true,
            escalateOnFindings: "xhigh",
            harness: "running",
          },
        }
      )
    );
    const kept = resolveRequestedRole(
      "review",
      [saved],
      sidecar(
        {},
        {
          review: {
            adversarial: false,
            escalateOnFindings: null,
            harness: "beta-agent",
            model: "request-model",
          },
        }
      ),
      "alpha-agent"
    );
    expect(kept.effective).toEqual({
      adversarial: true,
      effort: "xhigh",
      escalateOnFindings: "xhigh",
      harness: "beta-agent",
      model: "request-model",
      reviewLoop: REVIEW_LOOP_DEFAULTS,
      status: "resolved",
    });
    expect(kept.source).toEqual({
      adversarial: "repository",
      effort: "default",
      escalateOnFindings: "repository",
      harness: "request",
      model: "request",
      path: "/repository/authoring.json",
      reviewLoop: "default",
    });
    // Floors combine by the higher value in both directions.
    const floor = (
      savedFloor: "high" | "xhigh" | null,
      requested: "high" | "xhigh" | null
    ) =>
      resolveRequestedRole(
        "review",
        [
          layer(
            "personal",
            sidecar(
              {},
              { review: { escalateOnFindings: savedFloor, harness: "running" } }
            )
          ),
        ],
        sidecar(
          {},
          { review: { escalateOnFindings: requested, harness: "running" } }
        ),
        "alpha-agent"
      );
    expect(floor(null, "high")).toMatchObject({
      effective: { escalateOnFindings: "high" },
      source: { escalateOnFindings: "request" },
    });
    expect(floor("high", null)).toMatchObject({
      effective: { escalateOnFindings: "high" },
      source: { escalateOnFindings: "personal" },
    });
    expect(floor("xhigh", "high")).toMatchObject({
      effective: { escalateOnFindings: "xhigh" },
      source: { escalateOnFindings: "personal" },
    });
    // A request role that omits the gate fields leaves them, and their
    // provenance, with the saved layer; equal explicit values name the
    // request.
    const omitted = resolveRequestedRole(
      "review",
      [repository],
      sidecar(
        {},
        { review: { harness: "beta-agent", model: "request-model" } }
      ),
      "alpha-agent"
    );
    expect(omitted.effective).toMatchObject({
      adversarial: false,
      escalateOnFindings: "high",
      harness: "beta-agent",
      model: "request-model",
    });
    expect(omitted.source).toEqual({
      adversarial: "repository",
      effort: "default",
      escalateOnFindings: "repository",
      harness: "request",
      model: "request",
      path: "/repository/authoring.json",
      reviewLoop: "default",
    });
    expect(
      resolveRequestedRole(
        "review",
        [repository],
        sidecar(
          {},
          {
            review: {
              adversarial: false,
              escalateOnFindings: "high",
              harness: "beta-agent",
              model: "request-model",
            },
          }
        ),
        "alpha-agent"
      ).source
    ).toMatchObject({
      adversarial: "request",
      escalateOnFindings: "request",
      path: null,
    });
    // The file named is the highest file layer among the fields in force: a
    // repository gate kept over a personal model names the repository file,
    // and a role supplied entirely by the request and defaults names none.
    const mixed = resolveRequestedRole(
      "review",
      [
        layer(
          "repository",
          sidecar({}, { review: { adversarial: true, harness: "running" } })
        ),
        layer(
          "personal",
          sidecar({ "beta-agent": { model: "personal-beta" } })
        ),
      ],
      sidecar({}, { review: { harness: "beta-agent" } }),
      "alpha-agent"
    );
    expect(mixed.effective).toMatchObject({
      adversarial: true,
      harness: "beta-agent",
      model: "personal-beta",
    });
    expect(mixed.source).toEqual({
      adversarial: "repository",
      effort: "default",
      escalateOnFindings: "repository",
      harness: "request",
      model: "personal",
      path: "/repository/authoring.json",
      reviewLoop: "default",
    });
    expect(
      resolveRequestedRole(
        "proposals",
        [
          layer(
            "repository",
            sidecar(
              { "alpha-agent": { model: "repo-alpha" } },
              { proposals: { effort: "low", harness: "running" } }
            )
          ),
        ],
        sidecar(
          { "alpha-agent": { effort: "high", model: "request-alpha" } },
          { proposals: { harness: "alpha-agent" } }
        ),
        "alpha-agent"
      ).source
    ).toMatchObject({
      effort: "request",
      harness: "request",
      model: "request",
      path: null,
    });
    // A request that defines no role leaves the saved role and replaces
    // harness entries per id (rule 2).
    const entries = resolveRequestedRole(
      "review",
      [saved],
      sidecar({ "alpha-agent": { model: "request-alpha" } }),
      "alpha-agent"
    );
    expect(entries.effective).toMatchObject({
      adversarial: true,
      harness: "alpha-agent",
      model: "request-alpha",
    });
    expect(entries.source).toMatchObject({
      adversarial: "repository",
      harness: "repository",
      model: "request",
      path: "/repository/authoring.json",
    });
    // No request: exactly the saved resolution.
    expect(
      resolveRequestedRole("review", [saved], null, "alpha-agent")
    ).toEqual(resolveAuthoringRole("review", [saved], "alpha-agent"));
    // The proposals role takes the request like any layer; it has no gate.
    expect(
      resolveRequestedRole(
        "proposals",
        [repository],
        sidecar({}, { proposals: { effort: "max", harness: "alpha-agent" } }),
        "alpha-agent"
      )
    ).toMatchObject({
      effective: { effort: "max", harness: "alpha-agent", model: "repo-alpha" },
      source: {
        effort: "request",
        harness: "request",
        model: "repository",
        path: "/repository/authoring.json",
      },
    });
  });

  test("parses and validates --authoring-request like a file", () => {
    expect(parseAuthoringRequest(JSON.stringify(EMPTY))).toEqual(EMPTY);
    const path = join(temporary("request"), "request.json");
    writeFileSync(path, JSON.stringify(EMPTY));
    expect(parseAuthoringRequest(`@${path}`)).toEqual(EMPTY);
    expect(() => parseAuthoringRequest("{")).toThrow(
      "--authoring-request must be JSON or @path"
    );
    expect(() =>
      parseAuthoringRequest(
        JSON.stringify(
          loose({}, { review: { harness: "running", model: "named" } })
        )
      )
    ).toThrow("--authoring-request is invalid");
    expect(() => parseAuthoringRequest(JSON.stringify({ roles: {} }))).toThrow(
      "--authoring-request is invalid"
    );
  });
});

describe("harness detection", () => {
  test("reports session and home-root evidence, data-file order, and fails closed", () => {
    const roots = temporary("roots");
    mkdirSync(join(roots, ".gamma"));
    mkdirSync(join(roots, ".beta"));
    expect(
      detectHarnesses(DEFINITIONS, {
        environment: {
          BETA_THREAD_ID: "t-1",
          SIMPLE_CHANGES_HARNESS_ROOTS: roots,
        },
      })
    ).toEqual({
      detected: [
        {
          evidence: [
            "running session (BETA_THREAD_ID)",
            `harness root (${join(roots, ".beta")})`,
          ],
          id: "beta-agent",
          name: "Beta Agent",
        },
        {
          evidence: [`harness root (${join(roots, ".gamma")})`],
          id: "gamma",
          name: "Gamma",
        },
      ],
      running: "beta-agent",
    });
    expect(loadHarnessDefinitions().length).toBeGreaterThan(0);
    const broken = join(temporary("broken"), "harnesses.json");
    expect(() => loadHarnessDefinitions(broken)).toThrow(
      "missing or unreadable"
    );
    writeFileSync(
      broken,
      '{"schemaVersion":1,"harnesses":{"x":{"name":"x","homeRoots":["../up"],"sessionEnv":[]}}}'
    );
    expect(() => loadHarnessDefinitions(broken)).toThrow("malformed");
  });

  test("a fork's runtime/ package finds the harness data its fork carries", () => {
    const data = '{"schemaVersion":1,"harnesses":{}}';
    const place = (directory: string): string => {
      mkdirSync(join(directory, "agents"), { recursive: true });
      const path = join(directory, "agents", "harnesses.json");
      writeFileSync(path, data);
      return path;
    };
    // The upstream layout reads its own package root.
    const upstream = temporary("upstream-package");
    expect(packagedHarnessDataPath(upstream)).toBe(place(upstream));
    // A fork carries agents/ beside SKILL.md, above its runtime/ package.
    const fork = temporary("fork");
    const runtime = join(fork, "runtime");
    mkdirSync(runtime);
    const forkCopy = place(fork);
    expect(packagedHarnessDataPath(runtime)).toBe(forkCopy);
    expect(loadHarnessDefinitions(packagedHarnessDataPath(runtime))).toEqual(
      []
    );
    // A copy inside the runtime package still wins.
    const runtimeCopy = place(runtime);
    expect(packagedHarnessDataPath(runtime)).toBe(runtimeCopy);
    // Only a package named runtime looks one level up, and a missing file
    // still names the package's own path, so the error points there.
    const other = temporary("other");
    const nested = join(other, "package");
    mkdirSync(nested);
    place(other);
    expect(packagedHarnessDataPath(nested)).toBe(
      join(nested, "agents", "harnesses.json")
    );
    const bare = join(temporary("bare"), "runtime");
    mkdirSync(bare);
    expect(packagedHarnessDataPath(bare)).toBe(
      join(bare, "agents", "harnesses.json")
    );
    // A symlinked agents/ directory or data file could point outside the
    // fork, so neither is followed.
    const outside = temporary("outside");
    place(outside);
    const linkedDirectory = temporary("linked-directory");
    mkdirSync(join(linkedDirectory, "runtime"));
    symlinkSync(join(outside, "agents"), join(linkedDirectory, "agents"));
    expect(packagedHarnessDataPath(join(linkedDirectory, "runtime"))).toBe(
      join(linkedDirectory, "runtime", "agents", "harnesses.json")
    );
    const linkedFile = temporary("linked-file");
    mkdirSync(join(linkedFile, "runtime"));
    mkdirSync(join(linkedFile, "agents"));
    symlinkSync(
      join(outside, "agents", "harnesses.json"),
      join(linkedFile, "agents", "harnesses.json")
    );
    expect(packagedHarnessDataPath(join(linkedFile, "runtime"))).toBe(
      join(linkedFile, "runtime", "agents", "harnesses.json")
    );
  });
});

const fileState = (
  state: AuthoringFileState["state"],
  value?: AuthoringSidecar
): AuthoringFileState => ({
  errors: state === "malformed" ? ["bad"] : [],
  path: `/${state}.json`,
  state,
  ...(value ? { value } : {}),
});

describe("the 5.1.4 truth table", () => {
  const absent = fileState("absent");
  const valid = (value: AuthoringSidecar = EMPTY) => fileState("valid", value);
  const state = (input: {
    detectedCount: number;
    personal?: AuthoringFileState;
    repository?: AuthoringFileState;
    setupStyle?: "recommended" | "walkthrough" | "customize" | "run";
    writeCapable?: boolean;
  }) =>
    authoringQuestionState({
      detectedCount: input.detectedCount,
      personal: input.personal ?? absent,
      repository: input.repository ?? absent,
      setupStyle: input.setupStyle ?? "recommended",
      writeCapable: input.writeCapable ?? true,
    });

  test("covers every row in every setup style", () => {
    expect(state({ detectedCount: 3, writeCapable: false })).toEqual({
      models: "not-applicable",
      review: "not-applicable",
    });
    expect(
      state({ detectedCount: 2, repository: fileState("malformed") })
    ).toEqual({
      models: "repair",
      review: "repair",
    });
    for (const setupStyle of ["recommended", "run"] as const) {
      expect(state({ detectedCount: 0, setupStyle })).toEqual({
        models: "pending",
        review: "not-applicable",
      });
      expect(state({ detectedCount: 1, setupStyle })).toEqual({
        models: "pending",
        review: "not-applicable",
      });
      expect(
        state({ detectedCount: 1, personal: valid(), setupStyle })
      ).toEqual({
        models: "answered",
        review: "not-applicable",
      });
    }
    for (const setupStyle of ["customize", "walkthrough"] as const) {
      expect(state({ detectedCount: 0, setupStyle })).toEqual({
        models: "pending",
        review: "pending",
      });
      expect(
        state({ detectedCount: 1, repository: valid(), setupStyle })
      ).toEqual({
        models: "answered",
        review: "pending",
      });
    }
    for (const setupStyle of [
      "recommended",
      "run",
      "customize",
      "walkthrough",
    ] as const) {
      expect(state({ detectedCount: 2, setupStyle })).toEqual({
        models: "pending",
        review: "pending",
      });
      expect(
        state({ detectedCount: 2, personal: valid(), setupStyle })
      ).toEqual({
        models: "answered",
        review: "pending",
      });
      // R1 option 3's recorded role answers the review question.
      expect(
        state({
          detectedCount: 2,
          repository: valid(
            sidecar({}, { review: { adversarial: false, harness: "running" } })
          ),
          setupStyle,
        })
      ).toEqual({ models: "answered", review: "answered" });
    }
  });

  test("a second harness detected later makes review pending again", () => {
    const fixture = createTestRepository();
    repositories.push(fixture);
    const roots = temporary("roots");
    const config = temporary("config");
    const environment = {
      SIMPLE_CHANGES_CONFIG_DIR: config,
      SIMPLE_CHANGES_HARNESS_ROOTS: roots,
    };
    mkdirSync(join(roots, ".alpha"));
    const harnessDataPath = dataFile();
    // A single-harness recommended setup records no review role.
    writeAuthoringSidecar(
      authoringPaths(fixture.root, { environment }).repository,
      sidecar(
        { "alpha-agent": { effort: "xhigh", model: "most-capable" } },
        {
          proposals: { harness: "running" },
        }
      ),
      false
    );
    const before = resolveRepositoryAuthoring(fixture.root, {
      environment,
      harnessDataPath,
    });
    expect(before.authoringQuestion).toEqual({
      models: "answered",
      review: "not-applicable",
    });
    mkdirSync(join(roots, ".beta"));
    const after = resolveRepositoryAuthoring(fixture.root, {
      environment,
      harnessDataPath,
    });
    expect(after.detectedHarnesses.map(({ id }) => id)).toEqual([
      "alpha-agent",
      "beta-agent",
    ]);
    expect(after.authoringQuestion).toEqual({
      models: "answered",
      review: "pending",
    });
  });
});

describe("model identity", () => {
  test("a model ID is an ID-shaped name, folded for case and one provider prefix", () => {
    for (const [value, id] of [
      ["model-5-5", "model-5-5"],
      ["Model-5-5", "model-5-5"],
      ["  model-5.5  ", "model-5.5"],
      ["vendor/model-5-5", "model-5-5"],
      ["model_5_5", "model_5_5"],
    ] as const) {
      expect([value, canonicalModelId(value)]).toEqual([value, id]);
    }
  });

  test("a display name, an effort label, a note, or the sentinel is not an ID", () => {
    for (const value of [
      "Model 5.5",
      "model-5-5 high",
      "model-5-5 (version unknown)",
      "model-5-5, reasoning: high",
      "model-5-5=high",
      "a/b/model-5-5",
      "-model",
      "",
      "   ",
      "most-capable",
      // An effort setting alone is never a model, in any case or prefix.
      "high",
      "XHigh",
      "provider/max",
      "low",
      "medium",
      null,
      undefined,
    ]) {
      expect([value, canonicalModelId(value)]).toEqual([value, null]);
    }
  });

  test("different IDs stay different, and no alias is assumed", () => {
    expect(MODEL_ID_ALIASES).toEqual({});
    for (const [left, right] of [
      ["model-5", "model-5-5"],
      ["coder", "coder-max"],
      ["model_5_5", "model-5-5"],
    ] as const) {
      expect(canonicalModelId(left)).not.toBe(canonicalModelId(right));
    }
  });
});

describe("sidecar files", () => {
  test("writes atomically and refuses malformed or symlinked targets", () => {
    const directory = temporary("files");
    const path = join(directory, "authoring.json");
    expect(writeAuthoringSidecar(path, EMPTY, true)).toEqual({
      path,
      written: true,
    });
    expect(writeAuthoringSidecar(path, EMPTY, true)).toEqual({
      path,
      written: false,
    });
    expect(() => writeAuthoringSidecar(path, { ...EMPTY, x: 1 }, true)).toThrow(
      "authoring answer is invalid"
    );
    writeFileSync(path, '{"schemaVersion":1}');
    expect(readAuthoringFile(path).state).toBe("malformed");
    expect(() => writeAuthoringSidecar(path, EMPTY, true)).toThrow(
      "Repair or remove"
    );
    expect(readFileSync(path, "utf8")).toBe('{"schemaVersion":1}');
    rmSync(path);
    const elsewhere = join(directory, "elsewhere.json");
    writeFileSync(elsewhere, `${JSON.stringify(EMPTY)}\n`);
    symlinkSync(elsewhere, path);
    expect(readAuthoringFile(path).state).toBe("malformed");
    rmSync(path);
  });

  test("keeps the original sidecar and removes staging files on write failure", () => {
    const directory = temporary("failed-write");
    const path = join(directory, "authoring.json");
    const kept = sidecar({ gamma: { model: "kept" } });
    writeAuthoringSidecar(path, kept, true);
    // Windows ignores directory write bits. A read-only destination blocks
    // the real final rename after staging succeeds.
    const windows = process.platform === "win32";
    chmodSync(windows ? path : directory, windows ? 0o444 : 0o500);
    try {
      expect(() => writeAuthoringSidecar(path, EMPTY, true)).toThrow();
    } finally {
      chmodSync(windows ? path : directory, windows ? 0o600 : 0o700);
    }
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(kept);
    expect(
      readdirSync(directory).filter((name) => name.endsWith(".tmp"))
    ).toEqual([]);
  });

  test("refuses to replace a target that changed during staging, and serializes writers by target without takeover", () => {
    const directory = temporary("staging");
    const path = join(directory, "authoring.json");
    const kept = sidecar({ gamma: { model: "kept" } });
    writeAuthoringSidecar(path, kept, true);
    // Another writer (any process) leaves a malformed file mid-write.
    const chmod = spyOn(fs, "chmodSync").mockImplementationOnce(((
      target: fs.PathLike,
      mode: fs.Mode
    ) => {
      writeFileSync(path, "{ not json");
      chmod.mockRestore();
      fs.chmodSync(target, mode);
    }) as typeof fs.chmodSync);
    try {
      expect(() => writeAuthoringSidecar(path, EMPTY, true)).toThrow(
        "changed while this answer was being written"
      );
    } finally {
      chmod.mockRestore();
    }
    expect(readFileSync(path, "utf8")).toBe("{ not json");
    expect(readdirSync(directory).sort()).toEqual(["authoring.json"]);
    rmSync(path);
    // Different bytes that decode to the same text (a literal U+FFFD turned
    // into one invalid byte) are still a change: raw bytes are compared.
    writeAuthoringSidecar(path, sidecar({ gamma: { model: "kept�" } }), true);
    const bytes = readFileSync(path);
    const at = bytes.indexOf(Buffer.from("�", "utf8"));
    expect(at).toBeGreaterThan(0);
    const invalid = Buffer.concat([
      bytes.subarray(0, at),
      Buffer.from([0x80]),
      bytes.subarray(at + 3),
    ]);
    expect(invalid.toString("utf8")).toBe(bytes.toString("utf8"));
    const corrupt = spyOn(fs, "chmodSync").mockImplementationOnce(((
      target: fs.PathLike,
      mode: fs.Mode
    ) => {
      writeFileSync(path, invalid);
      corrupt.mockRestore();
      fs.chmodSync(target, mode);
    }) as typeof fs.chmodSync);
    try {
      expect(() => writeAuthoringSidecar(path, EMPTY, true)).toThrow(
        "changed while this answer was being written"
      );
    } finally {
      corrupt.mockRestore();
    }
    expect(readFileSync(path).equals(invalid)).toBe(true);
    expect(readdirSync(directory).sort()).toEqual(["authoring.json"]);
    rmSync(path);
    // Another writer's lock refuses, even one left by an exited process:
    // no owner check is atomic with a takeover, so the owner removes it.
    const lockPath = `${path}.lock`;
    const exited = spawnSync(["true"]).pid;
    for (const pid of [process.pid, exited]) {
      const owner = `${JSON.stringify({ hostname: hostname(), pid, token: "other" })}\n`;
      writeFileSync(lockPath, owner);
      expect(() => writeAuthoringSidecar(path, EMPTY, true)).toThrow(
        `Another authoring write holds ${lockPath} (PID ${pid} on ${hostname()})`
      );
      expect(existsSync(path)).toBe(false);
      expect(readFileSync(lockPath, "utf8")).toBe(owner);
    }
    rmSync(lockPath);
    expect(writeAuthoringSidecar(path, EMPTY, true).written).toBe(true);
    expect(readdirSync(directory).sort()).toEqual(["authoring.json"]);
  });

  test("resolves the Simple Changelogs personal sidecar with that skill's rules", () => {
    expect(
      changelogsPersonalAuthoringPath({
        environment: { SIMPLE_CHANGELOGS_CONFIG_DIR: "/override" },
        homeDirectory: "/home/u",
        platform: "linux",
      })
    ).toBe(resolve("/override/authoring.json"));
    expect(
      changelogsPersonalAuthoringPath({
        environment: { SIMPLE_CHANGELOGS_CONFIG_DIR: "/x/simple-changelogs" },
        homeDirectory: "/home/u",
        platform: "linux",
      })
    ).toBe(resolve("/x/simple-changelogs/authoring.json"));
    expect(
      changelogsPersonalAuthoringPath({
        environment: {},
        homeDirectory: "/Users/u",
        platform: "darwin",
      })
    ).toBe(
      join(
        "/Users/u/Library/Application Support/simple-changelogs/authoring.json"
      )
    );
    expect(
      changelogsPersonalAuthoringPath({
        environment: { XDG_CONFIG_HOME: "/xdg" },
        homeDirectory: "/home/u",
        platform: "linux",
      })
    ).toBe(join("/xdg/simple-changelogs/authoring.json"));
    expect(
      changelogsPersonalAuthoringPath({
        environment: {},
        homeDirectory: "/home/u",
        platform: "linux",
      })
    ).toBe(join("/home/u/.config/simple-changelogs/authoring.json"));
    expect(
      changelogsPersonalAuthoringPath({
        environment: { APPDATA: "C:\\\\Roaming" },
        homeDirectory: "C:\\\\Users\\\\u",
        platform: "win32",
      })
    ).toBe(join("C:\\\\Roaming", "simple-changelogs", "authoring.json"));
  });

  test("pre-fills from the repository sidecar, then the personal one, ignoring malformed files", () => {
    const fixture = createTestRepository();
    repositories.push(fixture);
    const config = temporary("changelogs-config");
    const environment = { SIMPLE_CHANGELOGS_CONFIG_DIR: config };
    expect(changelogsHarnessPrefill(fixture.root, { environment })).toBeNull();
    const releaseNotes = (harnesses: AuthoringSidecar["harnesses"]) =>
      `${JSON.stringify({
        harnesses,
        roles: { "release-notes": { harness: "running" } },
        schemaVersion: 1,
      })}\n`;
    writeFileSync(
      join(config, "authoring.json"),
      releaseNotes({ gamma: null })
    );
    expect(changelogsHarnessPrefill(fixture.root, { environment })).toEqual({
      harnesses: ["gamma"],
      path: join(config, "authoring.json"),
    });
    // A CMS-only or any other distribution uses the same repository file.
    writeFileSync(
      join(fixture.root, ".simple-changelogs-authoring.json"),
      releaseNotes({
        "alpha-agent": { model: "most-capable" },
        "beta-agent": null,
      })
    );
    expect(
      changelogsHarnessPrefill(fixture.root, { environment })?.harnesses
    ).toEqual(["alpha-agent", "beta-agent"]);
    // A malformed repository file is treated as absent.
    writeFileSync(
      join(fixture.root, ".simple-changelogs-authoring.json"),
      '{"schemaVersion":1,"roles":{"review":{"harness":"running"}},"harnesses":{}}'
    );
    expect(changelogsHarnessPrefill(fixture.root, { environment })?.path).toBe(
      join(config, "authoring.json")
    );
  });
});

describe("reviewer resolution before dispatch", () => {
  const authoringWith = (value: AuthoringSidecar, running: string | null) => {
    const fixture = createTestRepository();
    repositories.push(fixture);
    const environment: Record<string, string> = {
      SIMPLE_CHANGES_CONFIG_DIR: temporary("config"),
      SIMPLE_CHANGES_HARNESS_ROOTS: temporary("roots"),
    };
    if (running === "alpha-agent") {
      environment.ALPHA_SESSION_ID = "s-1";
    }
    writeAuthoringSidecar(
      authoringPaths(fixture.root, { environment }).repository,
      value,
      false
    );
    return {
      authoring: resolveRepositoryAuthoring(fixture.root, {
        environment,
        harnessDataPath: dataFile(),
      }),
      root: fixture.root,
    };
  };

  test("resolves, leaves unresolved, or blocks a provisional adversarial reviewer", () => {
    const crossHarness = authoringWith(
      sidecar(
        { "alpha-agent": { model: "a-1" }, "beta-agent": { model: "b-1" } },
        {
          proposals: { harness: "running" },
          review: { adversarial: true, harness: "beta-agent" },
        }
      ),
      "alpha-agent"
    );
    expect(
      resolveReviewer({
        authoring: crossHarness.authoring,
        repositoryRoot: crossHarness.root,
      })
    ).toMatchObject({
      harness: "beta-agent",
      mode: "provisional",
      model: "b-1",
      status: "resolved",
    });
    const sameModel = authoringWith(
      sidecar(
        { "alpha-agent": { model: "a-1" } },
        {
          review: { adversarial: true, harness: "alpha-agent", model: "a-1" },
        }
      ),
      "alpha-agent"
    );
    expect(
      resolveReviewer({
        authoring: sameModel.authoring,
        repositoryRoot: sameModel.root,
      })
    ).toMatchObject({ reason: "reviewer-not-distinct", status: "blocked" });
    const nullTarget = authoringWith(
      sidecar(
        { "beta-agent": null },
        {
          review: { adversarial: true, harness: "beta-agent" },
        }
      ),
      "alpha-agent"
    );
    expect(
      resolveReviewer({
        authoring: nullTarget.authoring,
        repositoryRoot: nullTarget.root,
      })
    ).toMatchObject({ reason: "reviewer-not-distinct", status: "blocked" });
    const unknownAuthor = authoringWith(
      sidecar({}, { review: { adversarial: true, harness: "beta-agent" } }),
      null
    );
    expect(
      resolveReviewer({
        authoring: unknownAuthor.authoring,
        repositoryRoot: unknownAuthor.root,
      })
    ).toMatchObject({
      reason: "running-harness-unknown",
      status: "unresolved",
    });
    // Under adversarial: false no identity is compared.
    const plain = authoringWith(
      sidecar(
        { "alpha-agent": { model: "a-1" } },
        {
          review: { adversarial: false, harness: "running" },
        }
      ),
      "alpha-agent"
    );
    expect(
      resolveReviewer({
        authoring: plain.authoring,
        repositoryRoot: plain.root,
      })
    ).toMatchObject({
      harness: "alpha-agent",
      model: "a-1",
      status: "resolved",
    });
  });
});

const runCli = (
  args: string[],
  env: Record<string, string>
): { exitCode: number; stderr: string; stdout: string } => {
  const result = spawnSync([process.execPath, cliPath, ...args], {
    env: { ...process.env, ...env },
    stderr: "pipe",
    stdout: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stderr: decoder.decode(result.stderr),
    stdout: decoder.decode(result.stdout),
  };
};

describe("setup --authoring and initialize", () => {
  test("records the answer as a standalone transaction and reports it through initialize", () => {
    const fixture = createTestRepository();
    repositories.push(fixture);
    const roots = temporary("roots");
    mkdirSync(join(roots, ".claude"));
    mkdirSync(join(roots, ".codex"));
    const env = {
      SIMPLE_CHANGES_CONFIG_DIR: temporary("config"),
      SIMPLE_CHANGES_HARNESS_ROOTS: roots,
    };
    const initialize = (mode: string, extra: string[] = []) => {
      const run = runCli(
        [
          "initialize",
          "--mode",
          mode,
          "--repo",
          fixture.root,
          "--json",
          ...extra,
        ],
        env
      );
      expect(run.stderr).toBe("");
      return JSON.parse(run.stdout) as Record<string, unknown>;
    };
    const before = initialize("queue");
    expect(before.authoringQuestion).toEqual({
      models: "pending",
      review: "pending",
    });
    expect((before.detectedHarnesses as { id: string }[]).length).toBe(2);
    expect(before.reviewer).toMatchObject({ mode: "provisional" });
    for (const mode of ["preview", "pause", "sync"]) {
      expect(initialize(mode).authoringQuestion).toEqual({
        models: "not-applicable",
        review: "not-applicable",
      });
    }
    const refused = runCli(
      [
        "setup",
        "--authoring",
        JSON.stringify(EMPTY),
        "--scope",
        "run",
        "--confirm",
        "--repo",
        fixture.root,
      ],
      env
    );
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain("--scope repository or --scope personal");
    const unconfirmed = runCli(
      [
        "setup",
        "--authoring",
        JSON.stringify(EMPTY),
        "--scope",
        "repository",
        "--repo",
        fixture.root,
      ],
      env
    );
    expect(unconfirmed.stderr).toContain("requires --confirm");
    const answerPath = join(temporary("answer"), "answer.json");
    writeFileSync(
      answerPath,
      JSON.stringify(
        sidecar(
          {
            "claude-code": { model: "most-capable" },
            codex: { model: "most-capable" },
          },
          {
            proposals: { harness: "running" },
            review: { adversarial: false, harness: "running" },
          }
        )
      )
    );
    const recorded = runCli(
      [
        "setup",
        "--authoring",
        `@${answerPath}`,
        "--scope",
        "repository",
        "--confirm",
        "--repo",
        fixture.root,
        "--json",
      ],
      env
    );
    expect(recorded.stderr).toBe("");
    const output = JSON.parse(recorded.stdout) as {
      authoring: { path: string; scope: string; written: boolean };
      authoringQuestion: unknown;
      summary: string;
    };
    expect(output.authoring).toEqual({
      path: join(fixture.root, ".simple-changes-authoring.json"),
      scope: "repository",
      written: true,
    });
    expect(output.summary).toContain("Commit this file with your policy");
    expect(output.summary).toContain("0.28.0 or later");
    expect(output.authoringQuestion).toEqual({
      models: "answered",
      review: "answered",
    });
    expect(existsSync(join(fixture.root, ".simple-changes.json"))).toBe(false);
    const after = initialize("queue", [
      "--proposal",
      "7",
      "--head",
      git(fixture.root, ["rev-parse", "HEAD"]),
    ]);
    expect(after.authoringQuestion).toEqual({
      models: "answered",
      review: "answered",
    });
    // The running harness is unknown in this environment, so the review
    // target cannot be resolved; the verified evidence still validates.
    expect(after.reviewer).toMatchObject({
      mode: "verified",
      proposal: { proposalId: "7" },
      reason: "running-harness-unknown",
      status: "unresolved",
    });
    const identified = runCli(
      [
        "initialize",
        "--mode",
        "queue",
        "--repo",
        fixture.root,
        "--json",
        "--proposal",
        "7",
        "--head",
        git(fixture.root, ["rev-parse", "HEAD"]),
      ],
      { ...env, CLAUDE_CODE_SESSION_ID: "authoring-test-session" }
    );
    expect(JSON.parse(identified.stdout).reviewer).toMatchObject({
      mode: "verified",
      reason: "authors-not-recorded",
      status: "unresolved",
    });
    // The request layer: applied for one invocation, visible as `request`,
    // never written and never an answer (design 2.3 rule 6, 5.1.4).
    const sidecarPath = join(fixture.root, ".simple-changes-authoring.json");
    const savedBytes = readFileSync(sidecarPath, "utf8");
    const request = JSON.stringify(
      sidecar(
        { "claude-code": { effort: "high", model: "request-model" } },
        {
          review: {
            adversarial: true,
            escalateOnFindings: "xhigh",
            harness: "claude-code",
            model: "review-model",
          },
        }
      )
    );
    const requested = runCli(
      [
        "initialize",
        "--mode",
        "queue",
        "--repo",
        fixture.root,
        "--json",
        "--authoring-request",
        request,
      ],
      { ...env, CLAUDE_CODE_SESSION_ID: "authoring-test-session" }
    );
    expect(requested.stderr).toBe("");
    const withRequest = JSON.parse(requested.stdout) as {
      authoring: {
        effective: { proposals: unknown; review: unknown };
        source: { proposals: unknown; review: unknown };
      };
      authoringQuestion: unknown;
      reviewer: Record<string, unknown>;
    };
    expect(withRequest.authoring.effective.review).toEqual({
      adversarial: true,
      effort: "high",
      escalateOnFindings: "xhigh",
      harness: "claude-code",
      model: "review-model",
      reviewLoop: REVIEW_LOOP_DEFAULTS,
      status: "resolved",
    });
    expect(withRequest.authoring.source.review).toEqual({
      adversarial: "request",
      effort: "request",
      escalateOnFindings: "request",
      harness: "request",
      model: "request",
      path: null,
      reviewLoop: "default",
    });
    expect(withRequest.authoring.effective.proposals).toMatchObject({
      harness: "claude-code",
      model: "request-model",
    });
    expect(withRequest.authoring.source.proposals).toEqual({
      effort: "request",
      harness: "repository",
      model: "request",
      path: sidecarPath,
    });
    expect(withRequest.reviewer).toMatchObject({
      adversarial: true,
      harness: "claude-code",
      mode: "provisional",
      model: "review-model",
      reason: null,
      status: "resolved",
    });
    expect(withRequest.authoringQuestion).toEqual({
      models: "answered",
      review: "answered",
    });
    expect(readFileSync(sidecarPath, "utf8")).toBe(savedBytes);
    const plainText = runCli(
      [
        "initialize",
        "--mode",
        "queue",
        "--repo",
        fixture.root,
        "--authoring-request",
        request,
      ],
      { ...env, CLAUDE_CODE_SESSION_ID: "authoring-test-session" }
    );
    expect(plainText.stdout).toContain(
      "Authoring request applied to this invocation only (nothing saved): proposals.effort, proposals.model, review.adversarial, review.effort, review.escalateOnFindings, review.harness, review.model."
    );
    const invalidRequest = runCli(
      [
        "initialize",
        "--mode",
        "queue",
        "--repo",
        fixture.root,
        "--json",
        "--authoring-request",
        JSON.stringify({ schemaVersion: 1 }),
      ],
      env
    );
    expect(invalidRequest.exitCode).toBe(2);
    expect(invalidRequest.stderr).toContain("--authoring-request is invalid");
    expect(invalidRequest.stdout).toBe("");
    const halfVerified = runCli(
      [
        "initialize",
        "--mode",
        "queue",
        "--repo",
        fixture.root,
        "--proposal",
        "!7",
      ],
      env
    );
    expect(halfVerified.exitCode).not.toBe(0);
    expect(halfVerified.stderr).toContain(
      "--proposal and --head must be given together"
    );
  });
});

describe("broken harness data", () => {
  test("initialize reports failed detection instead of an empty result", () => {
    const fixture = createTestRepository();
    repositories.push(fixture);
    const copy = join(temporary("installed"), "simple-changes");
    cpSync(resolve(repositoryRoot, "skills/simple-changes"), copy, {
      recursive: true,
    });
    rmSync(join(copy, "agents", "harnesses.json"));
    const roots = temporary("roots");
    mkdirSync(join(roots, ".claude"));
    const result = spawnSync(
      [
        process.execPath,
        join(copy, "scripts", "simple-changes.ts"),
        "initialize",
        "--mode",
        "queue",
        "--repo",
        fixture.root,
        "--json",
      ],
      {
        env: {
          ...process.env,
          SIMPLE_CHANGES_CONFIG_DIR: temporary("config"),
          SIMPLE_CHANGES_HARNESS_ROOTS: roots,
        },
        stderr: "pipe",
        stdout: "pipe",
      }
    );
    const status = JSON.parse(decoder.decode(result.stdout)) as {
      authoringErrors: string[];
      detectedHarnesses: unknown[];
    };
    expect(status.detectedHarnesses).toEqual([]);
    expect(status.authoringErrors.join(" ")).toContain("harnesses.json");
  });
});

describe("older copies", () => {
  test("closed policy, lease, and run-state schemas gain no authoring or ledger field", () => {
    const schemaText = (name: string): string =>
      readFileSync(
        resolve(
          repositoryRoot,
          `skills/simple-changes/evals/schemas/${name}.schema.json`
        ),
        "utf8"
      );
    for (const name of [
      "repo-policy",
      "loop-lease",
      "run-state",
      "worktree-coordination",
    ]) {
      const text = schemaText(name);
      expect({
        mentions: AUTHORING_FIELD.test(text),
        name,
      }).toEqual({
        mentions: false,
        name,
      });
    }
  });

  test("a repository with a sidecar and a ledger still loads its policy and inventory unchanged", () => {
    const fixture = createTestRepository();
    repositories.push(fixture);
    const policy = `${JSON.stringify({
      concurrentWork: "allow-claimed",
      defaultFinish: "open-change-request",
      guidance: { version: 1 },
      productionDeploy: "ask",
      questions: "blocking-only",
      review: "repository-policy",
      schemaVersion: 1,
    })}\n`;
    writeFileSync(join(fixture.root, ".simple-changes.json"), policy);
    writeFileSync(
      join(fixture.root, ".simple-changes-authoring.json"),
      `${JSON.stringify(EMPTY)}\n`
    );
    git(fixture.root, ["add", "."]);
    git(fixture.root, ["commit", "-m", "Policy and authoring"]);
    const ledgerDirectory = join(fixture.root, ".git", "simple-changes");
    mkdirSync(ledgerDirectory, { recursive: true });
    writeFileSync(
      join(ledgerDirectory, "review-ledger.json"),
      `${JSON.stringify({ attestations: {}, proposals: {}, replays: {}, schemaVersion: 1 })}\n`
    );
    const inventory = captureInventory(fixture.root);
    expect(inventory.policy.source).toBe("repository");
    expect(inventory.localChanges).toEqual([]);
    expect(
      readFileSync(join(fixture.root, ".simple-changes.json"), "utf8")
    ).toBe(policy);
    expect(existsSync(join(ledgerDirectory, "active-loop.json"))).toBe(false);
  });
});
