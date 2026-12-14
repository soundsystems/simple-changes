import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { YAML } from "bun";

const skillPath = new URL(
  "../../../skills/simple-changes/SKILL.md",
  import.meta.url
);
const MODE_TABLE_PATTERN = /\| Intent \| Mode \| Boundary \|[\s\S]*?\n\n/u;
const MODE_ROW_PATTERN = /^\| [^|]+ \| ([A-Za-z]+) \|/gmu;
const specPath = new URL("../SPEC.md", import.meta.url);
const changelogCoordinationPath = new URL(
  "../../../skills/simple-changes/references/changelog-coordination.md",
  import.meta.url
);
const deploymentPath = new URL(
  "../../../skills/simple-changes/references/deployments.md",
  import.meta.url
);
const changelogReceiptSchemaPath = new URL(
  "../../../skills/simple-changes/evals/schemas/changelog-receipt.schema.json",
  import.meta.url
);
const changelogRequestSchemaPath = new URL(
  "../../../skills/simple-changes/evals/schemas/changelog-request.schema.json",
  import.meta.url
);
const releaseDeliverySchemaPath = new URL(
  "../../../skills/simple-changes/evals/schemas/release-delivery-receipt.schema.json",
  import.meta.url
);
const runStateSchemaPath = new URL(
  "../../../skills/simple-changes/evals/schemas/run-state.schema.json",
  import.meta.url
);
const syncPath = new URL(
  "../../../skills/simple-changes/references/sync.md",
  import.meta.url
);
const shipCommunicationPath = new URL(
  "../../../skills/simple-changes/references/ship-communication.md",
  import.meta.url
);
const userCommunicationPath = new URL(
  "../../../skills/simple-changes/references/user-communication.md",
  import.meta.url
);
const inventoryConcurrencyPath = new URL(
  "../../../skills/simple-changes/references/inventory-and-concurrency.md",
  import.meta.url
);
const onboardingPath = new URL(
  "../../../skills/simple-changes/references/onboarding.md",
  import.meta.url
);
const guidanceUpdatesPath = new URL(
  "../../../skills/simple-changes/references/guidance-updates.md",
  import.meta.url
);
const setupAndPolicyPath = new URL(
  "../../../skills/simple-changes/references/setup-and-policy.md",
  import.meta.url
);
const ultraSimpleModePath = new URL(
  "../../../skills/simple-changes/references/ultra-simple-mode.md",
  import.meta.url
);
const reviewAndMergePath = new URL(
  "../../../skills/simple-changes/references/review-and-merge.md",
  import.meta.url
);
const harnessPushPath = new URL(
  "../../../skills/simple-changes/references/harness-push-authorization.md",
  import.meta.url
);
const migrationActionsPath = new URL(
  "../../../skills/simple-changes/references/migrations-and-high-risk-actions.md",
  import.meta.url
);
const cleanupCompletionPath = new URL(
  "../../../skills/simple-changes/references/cleanup-and-completion.md",
  import.meta.url
);
const readmePath = new URL("../../../README.md", import.meta.url);
const recoveryPath = new URL(
  "../../../skills/simple-changes/references/recovery.md",
  import.meta.url
);
const gitlabProviderPath = new URL(
  "../../../skills/simple-changes/references/providers/gitlab.md",
  import.meta.url
);
const codexMetadataPath = new URL(
  "../../../skills/simple-changes/agents/openai.yaml",
  import.meta.url
);
const runtimeLibraryDirectory = new URL(
  "../../../skills/simple-changes/scripts/lib/",
  import.meta.url
);
// loop-lease.ts only re-exports its command-group modules, so scan them all.
const LOOP_LEASE_SOURCE_PATTERN = /^loop-lease(?:-[a-z]+)?\.ts$/u;
const loopLeaseSources = readdirSync(runtimeLibraryDirectory).filter((file) =>
  LOOP_LEASE_SOURCE_PATTERN.test(file)
);
const runtimeSourcePaths = [
  "process.ts",
  "worktree-coordination.ts",
  ...loopLeaseSources,
].map((file) => new URL(file, runtimeLibraryDirectory));

const skillsDirectory = new URL("../../../skills/", import.meta.url);
const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;
// Agent Skills specification limit for the `compatibility` field.
const MAX_COMPATIBILITY_LENGTH = 500;

describe("packaged skill frontmatter", () => {
  test("every skill states its license and requirements and names no model", async () => {
    const names = (await readdir(skillsDirectory, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "publish-skill",
        "simple-changes",
        "update-local-forks",
      ])
    );
    const skills = await Promise.all(
      names.map(async (name) => ({
        name,
        skill: await readFile(
          new URL(`${name}/SKILL.md`, skillsDirectory),
          "utf8"
        ),
      }))
    );
    for (const { name, skill } of skills) {
      const frontmatter = YAML.parse(
        FRONTMATTER_PATTERN.exec(skill)?.[1] ?? ""
      ) as Record<string, unknown>;
      expect(frontmatter.license).toBe("Apache-2.0");
      expect(typeof frontmatter.compatibility).toBe("string");
      expect(String(frontmatter.compatibility).length).toBeGreaterThan(0);
      expect(String(frontmatter.compatibility).length).toBeLessThanOrEqual(
        MAX_COMPATIBILITY_LENGTH
      );
      if (name !== "publish-skill") {
        expect(frontmatter.compatibility).toBe(
          "Requires Git and Bun 1.2 or later"
        );
      }
      // Skills stay model-agnostic: no Claude Code-only model or effort keys,
      // and no metadata.models list.
      expect(frontmatter).not.toHaveProperty("model");
      expect(frontmatter).not.toHaveProperty("effort");
      expect(frontmatter.metadata ?? {}).not.toHaveProperty("models");
    }
  });
});

const PACKAGED_SKILLS = [
  "simple-changes",
  "publish-skill",
  "update-local-forks",
] as const;

/** Every Markdown file under a directory, as absolute paths, sorted. */
const walkMarkdown = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        return walkMarkdown(path);
      }
      return entry.name.endsWith(".md") ? [path] : [];
    })
    .sort();

// The contents list a reference opens with, and its `##` headings, outside
// code fences. The list is the run of top-level `- ` items that follows a
// `Contents:` line before the first `##` heading; nested items are ignored
// and the first other line ends it.
const FENCE_PATTERN = /^\s*(```|~~~)/u;
const CONTENTS_ITEM_PATTERN = /^- (.+)$/u;
const NESTED_ITEM_PATTERN = /^\s+- /u;
const MARKDOWN_ESCAPE_PATTERN = /\\([\\`*_{}[\]()#+\-.!])/gu;
const ANY_HEADING_PATTERN = /^(#{1,6})\s+(.*)$/u;
const SLUG_DROP_PATTERN = /[^\p{L}\p{N}\s_-]/gu;
const WHITESPACE_CHARACTER_PATTERN = /\s/gu;
const ANCHOR_LINK_PATTERN = /\]\(([^)\s#]*)#([^)\s]+)\)/gu;

const fenceAfter = (line: string, fence: string | null): string | null => {
  const marker = FENCE_PATTERN.exec(line)?.[1];
  if (!marker) {
    return fence;
  }
  if (fence === null) {
    return marker;
  }
  return marker === fence ? null : fence;
};

const outlineOf = (
  source: string
): { contents: string[] | null; headings: string[] } => {
  const headings: string[] = [];
  let contents: string[] | null = null;
  let listing = false;
  let fence: string | null = null;
  for (const line of source.split("\n")) {
    const wasFenced = fence !== null;
    fence = fenceAfter(line, fence);
    if (wasFenced || fence !== null) {
      listing = false;
    } else if (line.startsWith("## ")) {
      listing = false;
      headings.push(line.slice(3).trim());
    } else if (headings.length === 0) {
      const item = CONTENTS_ITEM_PATTERN.exec(line)?.[1];
      if (contents === null && line.trim() === "Contents:") {
        contents = [];
        listing = true;
      } else if (listing && item) {
        // A Markdown escape keeps an item such as `1\. Setup` a plain item.
        contents?.push(item.trim().replace(MARKDOWN_ESCAPE_PATTERN, "$1"));
      } else if (
        listing &&
        !NESTED_ITEM_PATTERN.test(line) &&
        (line.trim() !== "" || (contents?.length ?? 0) > 0)
      ) {
        listing = false;
      }
    }
  }
  return { contents, headings };
};

// GitHub and GitLab heading slugs: lowercase, punctuation dropped, spaces to
// hyphens. Every heading of any level outside code fences has one.
const anchorsOf = (source: string): Set<string> => {
  const anchors = new Set<string>();
  let fence: string | null = null;
  for (const line of source.split("\n")) {
    const wasFenced = fence !== null;
    fence = fenceAfter(line, fence);
    const heading = ANY_HEADING_PATTERN.exec(line)?.[2];
    if (!(wasFenced || fence !== null) && heading !== undefined) {
      anchors.add(
        heading
          .trim()
          .toLowerCase()
          .replace(SLUG_DROP_PATTERN, "")
          .replace(WHITESPACE_CHARACTER_PATTERN, "-")
      );
    }
  }
  return anchors;
};

// Claude Code keeps only the first ~5,000 tokens of a loaded skill after
// compaction, so the whole SKILL.md must fit. 17,500 bytes is 5,000 tokens at
// a conservative 3.5 bytes per token; move detail into a reference instead of
// raising it.
const SKILL_BYTE_BUDGET = 17_500;
// Agents preview the first lines of a reference to decide whether to read on,
// so every long reference opens with a contents list naming each `##` heading
// in order (ported from Simple Changelogs' distribution check).
const CONTENTS_LINE_THRESHOLD = 100;

describe("Simple Changes skill contract", () => {
  test("keeps the primary skill as a compact router", async () => {
    const skill = await readFile(skillPath, "utf8");
    expect(skill.split("\n").length).toBeLessThanOrEqual(500);
  });

  test("keeps SKILL.md inside the post-compaction token budget", async () => {
    const skill = await readFile(skillPath);
    expect(skill.byteLength).toBeLessThanOrEqual(SKILL_BYTE_BUDGET);
    // The table, the workflow steps, the invariants, and the router lead, so they survive compaction.
    const text = skill.toString("utf8");
    const order = [
      "## Classify the request",
      "## Core workflow",
      "## Authority and invariants",
      "## Reference router",
    ].map((heading) => text.indexOf(heading));
    expect(order.every((index) => index > 0)).toBe(true);
    expect(order).toEqual([...order].sort((left, right) => left - right));
    expect(text.indexOf("\n## ") + 1).toBe(order[0] ?? -1);
  });

  test("links every packaged reference directly from its SKILL.md", () => {
    const unlinked: string[] = [];
    for (const name of PACKAGED_SKILLS) {
      const root = join(skillsDirectory.pathname, name);
      const skill = readFileSync(join(root, "SKILL.md"), "utf8");
      const references = walkMarkdown(join(root, "references"));
      expect(references.length).toBeGreaterThan(0);
      for (const reference of references) {
        const relativePath = relative(root, reference);
        if (!skill.includes(`](${relativePath})`)) {
          unlinked.push(`${name}/${relativePath}`);
        }
      }
    }
    expect(unlinked).toEqual([]);
  });

  test("every long reference opens with a contents list of its sections", () => {
    const problems: string[] = [];
    for (const name of PACKAGED_SKILLS) {
      for (const reference of walkMarkdown(
        join(skillsDirectory.pathname, name, "references")
      )) {
        const source = readFileSync(reference, "utf8");
        const lineCount = source.split("\n").length - 1;
        const { contents, headings } = outlineOf(source);
        const label = relative(skillsDirectory.pathname, reference);
        if (contents === null) {
          if (lineCount > CONTENTS_LINE_THRESHOLD) {
            problems.push(
              `${label} has ${lineCount} lines but no Contents list`
            );
          }
        } else if (contents.join("\n") !== headings.join("\n")) {
          problems.push(
            `${label} Contents must list its ## headings exactly and in order`
          );
        }
      }
    }
    expect(problems).toEqual([]);
  });

  test("every heading anchor a packaged skill links to exists", () => {
    const broken: string[] = [];
    let checked = 0;
    for (const name of PACKAGED_SKILLS) {
      const root = join(skillsDirectory.pathname, name);
      for (const file of [
        join(root, "SKILL.md"),
        ...walkMarkdown(join(root, "references")),
      ]) {
        for (const [, target = "", anchor = ""] of readFileSync(
          file,
          "utf8"
        ).matchAll(ANCHOR_LINK_PATTERN)) {
          const resolved = target ? join(dirname(file), target) : file;
          checked += 1;
          if (!anchorsOf(readFileSync(resolved, "utf8")).has(anchor)) {
            broken.push(
              `${relative(skillsDirectory.pathname, file)} -> ${target}#${anchor}`
            );
          }
        }
      }
    }
    expect(broken).toEqual([]);
    expect(checked).toBeGreaterThan(10);
  });

  test("routes recovery to its own reference and keeps every recovery path there", async () => {
    const [skill, recovery, cleanup] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(recoveryPath, "utf8"),
      readFile(cleanupCompletionPath, "utf8"),
    ]);
    const normalizedSkill = skill.replace(/\s+/g, " ");
    const normalizedRecovery = recovery.replace(/\s+/g, " ");
    expect(normalizedSkill).toContain(
      "read [recovery](references/recovery.md) before acting"
    );
    // Every trigger, including the ones no loop reports.
    for (const trigger of [
      "when `loop status`, `loop verify`, or finalization reports a blocker",
      "a released or orphaned claim",
      "when merged work or orphaned worktrees have no loop to clean them up",
      "when an editor's or desktop app's worktree list is stale",
    ]) {
      expect(normalizedSkill).toContain(trigger);
    }
    expect(normalizedRecovery).toContain(
      "when an editor's or desktop app's worktree list is stale after cleanup"
    );
    for (const command of [
      'loop recover --agent-id "$AGENT_ID"',
      "loop recover --stale-lease",
      "worktree takeover",
      "worktree equivalence",
      "loop close-equivalent",
      "loop rebaseline",
      "worktree cleanup",
      "prune --approved-by",
      "worktree refresh-index",
      "loop recover-post-cleanup",
      "loop replan",
      "loop archive-recorded",
      "loop dispose-worktree",
      "loop retire-absent-worktree",
      "loop adopt-worktree",
      "loop accept-paused-change",
    ]) {
      expect(normalizedRecovery).toContain(command);
    }
    // The catalogue lives once, in recovery.md, not in the completion guide.
    expect(cleanup).not.toContain("**Nothing-to-ship close.**");
    expect(cleanup).not.toContain("### Replan a frozen shipment");
  });

  test("first-use onboarding explains the workflow before preference questions", async () => {
    const [skill, onboarding] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(onboardingPath, "utf8"),
    ]);
    const normalizedSkill = skill.replace(/\s+/g, " ");
    const normalizedOnboarding = onboarding.replace(/\s+/g, " ");

    expect(normalizedSkill).toContain(
      "The JSON result is not user-facing onboarding copy"
    );
    expect(normalizedOnboarding).toContain(
      "Use recommended setup (Recommended)"
    );
    expect(normalizedOnboarding).toContain("Walk me through it");
    expect(normalizedOnboarding).toContain("Sync with main");
    expect(normalizedOnboarding).toContain("Open changes for everything ready");
    expect(normalizedOnboarding).toContain("Ask one question at a time");
    expect(normalizedOnboarding).toContain(
      "This choice controls only where the workflow is remembered"
    );
    expect(normalizedOnboarding).toContain(
      "Never expose the raw handshake as though it were the onboarding question"
    );
    expect(normalizedOnboarding).toContain(
      "How should routine Ship requests run?"
    );
    expect(normalizedOnboarding).toContain("Break-glass by default (Advanced)");
    expect(normalizedOnboarding).toContain(
      "How should reviewed database migrations be handled during Ship?"
    );
  });

  test("run-only setup tells agents to pass its policy back for the run", async () => {
    const [skill, onboarding, setupAndPolicy] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(onboardingPath, "utf8"),
      readFile(setupAndPolicyPath, "utf8"),
    ]);
    const normalize = (text: string) => text.replace(/\s+/g, " ");
    expect(normalize(skill)).toContain(
      "after run-only setup, pass its `policy` as `--policy-request`"
    );
    expect(normalize(skill)).toContain(
      "only when `mutationAllowed` is true (run-only setup: `--policy-request`)"
    );
    const runOnly = normalize(onboarding);
    expect(runOnly).toContain("### Run-only setup");
    expect(runOnly).toContain(
      "pass setup's `policy` object, unchanged, as `--policy-request '<json>'` (or `@<file>`) to every later `initialize` and `loop start` of that run"
    );
    expect(runOnly).toContain(
      "and its `authoringAnswer`, when not null, as `--authoring-request`"
    );
    expect(runOnly).toContain(
      "It is never trusted with consequential authority"
    );
    expect(runOnly).toContain(
      "A malformed, partial, or stale request exits 2 and changes nothing"
    );
    expect(normalize(setupAndPolicy)).toContain(
      "pass its printed `policy` as `--policy-request` to every later `initialize` and `loop start` of that run"
    );
  });

  test("installed update notices use clear copy before any shipment loop", async () => {
    const [skill, guidance] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(guidanceUpdatesPath, "utf8"),
    ]);
    const normalizedSkill = skill.replace(/\s+/g, " ");
    const normalizedGuidance = guidance.replace(/\s+/g, " ");

    expect(normalizedGuidance).toContain(
      "**Simple Changes has recently been updated.**"
    );
    expect(normalizedGuidance).toContain(
      "ask those questions immediately, one at a time, before asking whether the user wants any walkthrough"
    );
    expect(normalizedGuidance).toContain(
      "**Simple Changelogs has recently been updated.**"
    );
    expect(normalizedGuidance).toContain("Continue with current settings");
    expect(normalizedSkill).toContain(
      "resolve the Simple Changelogs notice and the user's owner-controlled walkthrough, continue, defer, or release-notes choice before `loop start`"
    );
    expect(normalizedSkill).toContain(
      "Do not start a Ship loop, send the pre-ship brief, acquire a lease, then pause it for this explanation"
    );
    expect(normalizedGuidance).toContain(
      "Start the loop only after initialization returns `preLoopActionRequired: false`"
    );
    expect(normalizedGuidance).toContain(
      "do not recommend the expanded walkthrough by default"
    );
    expect(normalizedGuidance).toContain(
      "When no answer is required, say so plainly and recommend continuing with current settings"
    );
    const normalizedHarnessPush = (
      await readFile(harnessPushPath, "utf8")
    ).replace(/\s+/g, " ");
    expect(normalizedHarnessPush).toContain(
      "It does not grant credentials, > network access, force-push, branch-protection bypass"
    );
    expect(normalizedGuidance).toContain(
      "scoped-push explanation and confirmation from [harness-aware Git push authorization](harness-push-authorization.md)"
    );
  });

  test("Ship requests bundle every knowable permission without broadening authority", async () => {
    const [skill, communication] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(shipCommunicationPath, "utf8"),
    ]);
    const normalizedSkill = skill.replace(/\s+/g, " ");
    const normalizedCommunication = communication.replace(/\s+/g, " ");

    expect(normalizedSkill).toContain(
      "present them together in one exact-target checklist"
    );
    expect(normalizedCommunication).toContain(
      "Present one permission checklist rather than serial prompts"
    );
    expect(normalizedCommunication).toContain(
      "Let the user approve all listed items, decline all, or approve named IDs in one reply"
    );
    expect(normalizedCommunication).toContain(
      "Host sandbox and network approval dialogs may still be enforced separately"
    );
  });

  test("terminal loop lifecycle releases or relinquishes every controller", async () => {
    const [skill, inventory, cleanup, recovery] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(inventoryConcurrencyPath, "utf8"),
      readFile(cleanupCompletionPath, "utf8"),
      readFile(recoveryPath, "utf8"),
    ]);
    const normalizedSkill = skill.replace(/\s+/g, " ");
    const normalizedInventory = inventory.replace(/\s+/g, " ");
    const normalizedCleanup = cleanup.replace(/\s+/g, " ");
    const normalizedRecovery = recovery.replace(/\s+/g, " ");

    expect(normalizedSkill).toContain(
      "Before every terminal assistant response after a loop has started"
    );
    expect(normalizedSkill).toContain("loop finalize");
    expect(normalizedSkill).toContain(
      "automatically removes proven safe worktrees, stale metadata, and merged local branches"
    );
    expect(normalizedSkill).toContain(
      "An exact verified shipment may close with an unchanged primary explicitly preserved in its scope"
    );
    expect(normalizedRecovery).toContain(
      "exact current run ID and manifest digest plus approver and reason"
    );
    expect(normalizedInventory).toContain(
      "marks the controller `relinquished`"
    );
    expect(normalizedInventory).toContain(
      "A refresh keeps the scoped units and cannot add a path to a scoped source worktree, but it accepts new paths that the refreshed plan lists in `preserved` for any other worktree"
    );
    expect(normalizedInventory).toContain(
      "every path preserved earlier stays preserved while it is still changed, whatever the refreshed preview proposes for it. A refresh does not excuse the change itself"
    );
    expect(normalizedCleanup).toContain(
      "It releases a complete lease or relinquishes an incomplete one"
    );
    expect(normalizedCleanup).toContain(
      "Incomplete finalization relinquishes durable state and exits nonzero"
    );
  });

  test("runtime sources do not carry obsolete Biome suppressions", async () => {
    expect(loopLeaseSources).toContain("loop-lease.ts");
    expect(loopLeaseSources.length).toBeGreaterThan(1);
    const sources = await Promise.all(
      runtimeSourcePaths.map((path) => readFile(path, "utf8"))
    );
    const combinedSource = sources.join("\n");

    expect(combinedSource).not.toContain("noAwaitInLoops");
    expect(combinedSource).not.toContain("lint/style/useErrorCause");
  });

  test("Ship loops prove production matches the refreshed target head", async () => {
    const source = await readFile(skillPath, "utf8");
    const normalizedSource = source.replace(/\s+/g, " ");

    expect(normalizedSource).toContain(
      "refresh the canonical remote target branch (normally `main`)"
    );
    expect(normalizedSource).toContain(
      "Verify the live deployment observes the same revision, even when no deployment was created during this run"
    );
    expect(normalizedSource).toContain(
      "A Ship or resumed Ship loop is incomplete when the live revision differs from the latest canonical target revision"
    );
  });

  test("Web production requires negotiated phased release verification", async () => {
    const [
      skill,
      coordination,
      deployment,
      receiptSchema,
      requestSchema,
      deliverySchema,
    ] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(changelogCoordinationPath, "utf8"),
      readFile(deploymentPath, "utf8"),
      readFile(changelogReceiptSchemaPath, "utf8"),
      readFile(changelogRequestSchemaPath, "utf8"),
      readFile(releaseDeliverySchemaPath, "utf8"),
    ]);

    const normalizedSkill = skill.replace(/\s+/g, " ");
    const normalizedCoordination = coordination.replace(/\s+/g, " ");
    expect(normalizedCoordination).toContain(
      "a provider must not advertise `shared-version-lines` in a repository until every Simple Changes controller there, including fork copies, is 0.23.0 or later"
    );
    expect(normalizedCoordination).toContain(
      "`catch-up` takes exactly H, and only for a train below H"
    );
    expect(normalizedCoordination).toContain(
      "The receipt's `decisionDigest` must cover the line state (`mode`, `members`, `memberVersions`, and `sharedVersion`)"
    );
    expect(normalizedCoordination).toContain(
      "A multi-train release set stays non-atomic"
    );
    const normalizedDeployment = deployment.replace(/\s+/g, " ");

    expect(normalizedSkill).toContain("read-only `verified` receipt");
    expect(normalizedSkill).toContain(
      "Treat every production Web deployment as a product release"
    );
    expect(normalizedSkill).toContain(
      "Negotiate supported versions and features from the provider's declared marker"
    );
    expect(normalizedCoordination).toContain(
      "Advertised schema digests are advisory"
    );
    expect(normalizedCoordination).toContain(
      "machine-readable `changelog-provider.json` beside its `SKILL.md`"
    );
    expect(normalizedCoordination).toContain(
      'targetContainedUnreleased: "integrated"'
    );
    expect(normalizedCoordination).toContain(
      "Deploy only that verified finalized target"
    );
    expect(normalizedDeployment).toContain(
      "require a v2 or later `verified` changelog receipt"
    );
    expect(normalizedDeployment).toContain(
      "composite `release-delivery-receipt`"
    );
    expect(requestSchema).toContain('"prepare-release-files"');
    expect(receiptSchema).toContain('"targetContainedUnreleased"');
    expect(receiptSchema).toContain('"const":"integrated"');
    expect(receiptSchema).toContain('"decision-required"');
    expect(receiptSchema).toContain('"classified"');
    expect(normalizedCoordination).toContain(
      "An operator-relevant result returns `classified`"
    );
    expect(normalizedCoordination).toContain(
      "proceed to `prepare` without requesting version or production approval"
    );
    expect(deliverySchema).toContain('"deployedRevision"');
  });

  test("ships the vendored protocol schemas minified, byte for byte", async () => {
    // Simple Changelogs vendors these two files byte-identically; both repos
    // produce them as JSON.stringify(JSON.parse(text)) + "\n".
    const paths = [changelogRequestSchemaPath, changelogReceiptSchemaPath];
    const shipped = await Promise.all(
      paths.map((path) => readFile(path, "utf8"))
    );
    expect(
      shipped.map((text) => text === `${JSON.stringify(JSON.parse(text))}\n`)
    ).toEqual([true, true]);
  });

  test("release-gate flags come only from their sources and features stay informational", async () => {
    const [spec, coordination, deployment, setupPolicy] = await Promise.all([
      readFile(specPath, "utf8"),
      readFile(changelogCoordinationPath, "utf8"),
      readFile(deploymentPath, "utf8"),
      readFile(setupAndPolicyPath, "utf8"),
    ]);
    const normalizedSpec = spec.replace(/\s+/g, " ");
    const normalizedCoordination = coordination.replace(/\s+/g, " ");
    const normalizedDeployment = deployment.replace(/\s+/g, " ");

    for (const rule of [
      "The gate takes its flags on trust and grants no authority, so no printed action, including `deploy`, is permission",
      "`--production`: start from the `productionDeploy` that `initialize --json` reports, which already applies the trust rule in [setup and policy](setup-and-policy.md) (a repository `allow` without its local trust receipt is `ask`). Current user direction may lower it (for example to `deny`) and never raises it above `ask`; a user's production approval goes in `--production-authorized`",
      "`--production-authorized`: only explicit current-request production authority for this exact target, under the production-authority rules in this skill's [SKILL.md](../SKILL.md) and [ship communication](ship-communication.md#compose-version-and-production-direction), never your own inference",
      "`--version-authorized`: only an explicit user version decision bound to this receipt's decision digest",
      "`--already-live`: only fresh provider evidence that the exact verified finalized target is live",
      "Route on the printed `action`, not the exit code: every decision, including `block`, exits 0",
      "A nonzero exit means the inputs were rejected and nothing was decided, which blocks the boundary",
    ]) {
      expect(normalizedCoordination).toContain(rule);
    }
    expect(normalizedCoordination).toContain(
      "Never move, replace, or delete a tag, and never tag from Sync or as a delegated author"
    );
    expect(normalizedDeployment).toContain(
      "repository policy is effective only with its local trust receipt"
    );
    expect(setupPolicy.replace(/\s+/g, " ")).toContain(
      "It likewise returns the effective `productionDeploy`, which is where `release-gate --production` starts (see [changelog coordination](changelog-coordination.md)) instead of a value read from the policy file"
    );
    expect(normalizedDeployment).toContain(
      "A `release-gate` decision is never that authority"
    );
    expect(normalizedSpec).toContain(
      "Passing `release-gate` a flag its documented source does not support (effective policy, a matching user decision, or fresh provider evidence), treating its printed decision as authority, or routing on its exit code instead of its `action`"
    );

    // Versions alone enable shared version lines; the feature is informational.
    expect(normalizedCoordination).toContain(
      "It needs request v2 and receipt v3, and the negotiated versions alone decide whether it is available"
    );
    expect(normalizedCoordination).toContain(
      "The `shared-version-lines` feature is optional and informational: negotiation reports it, but nothing gates on it"
    );
    expect(normalizedCoordination).toContain(
      "A provider may leave it out until it gates real behavior"
    );
    expect(normalizedCoordination).toContain(
      "Simple Changes 0.13.0 and later ignore unknown versions (earlier releases reject them, so advertising request v2 or receipt v3 needs every controller at 0.13.0 or later), but releases before 0.23.0 reject any feature outside their closed list"
    );
    expect(normalizedCoordination).not.toContain(
      "advertises together with the `shared-version-lines` feature"
    );
  });

  test("blocks unsafe production changes for installed clients", async () => {
    const [skill, migrationActions] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(migrationActionsPath, "utf8"),
    ]);
    const normalizedSkill = skill.replace(/\s+/g, " ");
    const normalizedMigrationActions = migrationActions.replace(/\s+/g, " ");

    expect(normalizedSkill).toContain(
      "Installed-client compatibility: <state> (<evidence and reason>)"
    );
    expect(normalizedSkill).toContain(
      "A new client release alone does not make a breaking rollout safe"
    );
    expect(normalizedMigrationActions).toContain(
      "without an enforced minimum-version boundary, older installed clients may still use the production backend"
    );
    for (const state of [
      "`compatible`",
      "`release-recommended`",
      "`incompatible`",
      "`unverified`",
    ]) {
      expect(normalizedMigrationActions).toContain(state);
    }
    expect(normalizedMigrationActions).toContain(
      "Use an expand-and-contract sequence instead"
    );
  });

  test("Onboarding explains the consequence of every option", async () => {
    const source = await readFile(skillPath, "utf8");
    const normalizedSource = source.replace(/\s+/g, " ");
    const onboarding = (await readFile(onboardingPath, "utf8")).replace(
      /\s+/g,
      " "
    );
    const setupAndPolicy = (await readFile(setupAndPolicyPath, "utf8")).replace(
      /\s+/g,
      " "
    );

    expect(normalizedSource).toContain(
      "show every option with its one-sentence consequence"
    );
    expect(onboarding).toContain(
      "**Put it up for review**: Create focused proposals, run checks, and stop."
    );
    expect(onboarding).toContain(
      "**Ask me first (Recommended)**: Merge automatically, then confirm before a production deployment."
    );
    expect(onboarding).toContain(
      "**Delegate when available (Recommended when installed)**: Use a compatible changelog skill when present;"
    );
    expect(onboarding).toContain(
      "**Only when blocked (Recommended)**: Continue through already-authorized work"
    );
    expect(onboarding).toContain(
      "**This run only**: Write no preference file and ask again next time."
    );
    expect(setupAndPolicy).toContain(
      "**Ask if it's ready (Recommended):** Ask whether the implementation is ready"
    );
    expect(setupAndPolicy).toContain(
      "**Automatically after implementation:** Hand off completed, verified implementation work immediately"
    );
    expect(setupAndPolicy).toContain(
      "**When I say it's ready:** Wait for the user to ask to put up, merge, ship"
    );
    expect(onboarding).toContain(
      "**Follow repository convention (Recommended)**: Use the established format"
    );
    expect(onboarding).toContain(
      "**Number and date**: Use zero-padded sequence and ISO date names"
    );
    expect(onboarding).toContain(
      "Ordinary UI source files, Git revisions, deployment identities, package versions, and release versions do not use this preference"
    );
    expect(onboarding).toContain(
      "Would you like me to install Simple Changelogs now?"
    );
    expect(onboarding).toContain(
      "When should I set up Simple Changelogs: now, after this shipment, or later?"
    );
    expect(onboarding).toContain("Never install it silently");
    expect(onboarding).toContain(
      "grant no version, release, publication, deployment, or data-write authority"
    );
    expect(normalizedSource).toContain(
      "When private global personal defaults already exist, disclose them before the main questions"
    );
    expect(onboarding).toContain(
      "I found existing global personal defaults. Would you like to use them for this run?"
    );
    expect(onboarding).toContain("Update global personal defaults");
    expect(onboarding).toContain("updated and overwritten");
  });

  test("Round-cap decisions judge findings against the goal and grant no authority", async () => {
    const [reviewAndMerge, setupAndPolicy, onboarding] = (
      await Promise.all(
        [reviewAndMergePath, setupAndPolicyPath, onboardingPath].map((path) =>
          readFile(path, "utf8")
        )
      )
    ).map((text) => text.replace(/\s+/g, " "));
    // The rubric's one home is review-and-merge.md, "Review rounds".
    for (const rule of [
      "Findings inside the goal are part of the work: fix them without asking, at any round.",
      "**`ask`** (the default, also when the setting is absent or unreadable): stop and ask the user whether to ship with the open findings filed as issues, change the design, or keep reviewing.",
      "**`decide`**: a fresh agent instance decides by the rubric below. Carry the decision out in the same turn and report it with a one-line override",
      "It is never a blocking question.",
      "an agent instance that wrote none of the proposal's commits and is not the run's controller",
      "Brief it with the change's goal, the open findings with their severities, a summary of the diff, the repository's threat model when it has one, and this rubric.",
      "**Ask the user** (`ask-user`) when the choice would ship with a blocking finding open (`blocking-open`); the fix needs wider scope or new authority (`wider-scope`); a redesign failed at its own job, meaning its new findings are the same kind of bug it was meant to remove (`redesign-failed`); or the decider is not confident (`not-confident`).",
      "New, narrower findings with clear fixes after a redesign mean the work is converging: keep fixing.",
      "**Fix** (`fix`, or `redesign` at most once per proposal) when the findings are inside the change's goal (`inside-goal`)",
      "**Ship with the findings filed as issues** (`ship-with-issues`) only for findings outside the goal (`outside-goal`): out-of-scope edge cases, nits, defects already on the target, or a fix larger than the change itself.",
      "File issues only under the authority the run already has to open proposals on that provider; otherwise list them in the report.",
      "It never grants push, merge, deploy, migration, or install authority, never skips or waives a review, and never counts as approval.",
      "Independence is per instance, as for a reviewer: a fresh child in the controller's session qualifies when the controller records from that session with `--instance` and the decider names a different instance.",
      "A retry with the same `--decision-id` and receipt records nothing new, and those checks run again: while the decision still applies the retry repeats its step, and once the setting, a newer head or round, coverage, independence, or the rubric rules it out, `currentValidity` says why and `next` says not to carry it out.",
      "when the latest round read an older head (`stale-round`), as a delayed review does: it still counts as a round, but its grades never decide a newer head;",
      "`initialize --proposal <id> --head <sha>` runs the same checks, against that head, before `reviewer.loop` gives a decision's step, and reports the verdict as `reviewer.currentCapDecision`.",
      "A decision they rule out stays recorded as history and is never carried out",
      "The result's `disclosure` names a decider that ran in another harness, or in the configured harness a model ID other than the configured one, compared canonically; a sentinel is the decider's to resolve.",
    ]) {
      expect(reviewAndMerge).toContain(rule);
    }
    expect(reviewAndMerge).not.toContain(
      "When the cap is reached, stop and ask the user"
    );
    // The fields' home is setup-and-policy.md, "Authoring preferences".
    for (const rule of [
      "`capDecision`: `ask`, the default, asks the user at the round cap as before; `decide` has a fresh agent instance decide",
      '`capDecider`: `{ "harness": "<agent id>", "model": "<model ID or sentinel>", "effort": "medium" }`',
      "The model is a model ID, never a display name or an effort label, or `fast-capable`, which the agent resolves at run time to its fastest model that is still strong at reasoning, recording the model ID that actually ran",
      "`ask` beats `decide`, so a request can turn `decide` into `ask` and never the reverse",
      "They sit in `extensions`, not in `reviewLoop` or a new role, because a reader that ignores them asks the user, which is stricter: 0.32.0 and 0.33.0 keep reading a sidecar that holds them",
      "Setup writes exactly two members itself, the review role's `capDecision` and `capDecider`, spelled as `JSON.stringify` spells them, and no other.",
      "A block written before 0.34.0 always asks the user at the cap and reads as `stale`.",
      "`authoringCapDecisionQuestion`; until it is answered the setting is `ask`.",
    ]) {
      expect(setupAndPolicy).toContain(rule);
    }
    expect(setupAndPolicy).not.toContain("setup never writes one itself");
    // The question's home is onboarding.md.
    for (const rule of [
      "Only when that answer keeps a round cap (not **Never; review until clean**), ask **When reviews reach the round cap, who should decide what to do next?**",
      "**A fast model decides, then tells you (Recommended)**",
      '**Ask me every time**: records `capDecision: "ask"`, today\'s behavior.',
      "**A specific model**: ask for the agent, the model ID",
      "With no agent identified, offer only options 2 and 3.",
      '"This chooses who makes the call at the round cap. It grants no push, merge, deploy or migration authority and never skips a review. You see the decision and the reason before merge."',
    ]) {
      expect(onboarding).toContain(rule);
    }
  });

  test("Completed-work handoff requires the configured readiness gate", async () => {
    const source = await readFile(skillPath, "utf8");
    const normalizedSource = source.replace(/\s+/g, " ");

    expect(normalizedSource).toContain(
      'initialize \\ --mode handoff \\ --agent-id "$AGENT_ID" \\ --json'
    );
    expect(normalizedSource).toContain(
      "Is this ready for Simple Changes, or do you want more changes first?"
    );
    expect(normalizedSource).toContain(
      "Continue only when `mutationAllowed` is true"
    );
    expect(normalizedSource).toContain(
      "Do not invoke it after planning, diagnosis, read-only work"
    );
  });

  test("Queue mode reports every discovered deferred unit", async () => {
    const source = await readFile(skillPath, "utf8");
    const normalizedSource = source.replace(/\s+/g, " ");

    expect(normalizedSource).toContain("Queue does not mean");
    expect(normalizedSource).toContain("outstanding-work ledger");
    expect(normalizedSource).toContain("may not silently omit it");
    expect(normalizedSource).toContain("**Outstanding work**");
    expect(normalizedSource).toContain(
      "including clean branches and separate worktrees"
    );
    expect(normalizedSource).toContain("current revision/state");
    expect(normalizedSource).toContain("why it was deferred");
    expect(normalizedSource).toContain("the next action");
  });

  test("public release receipts end with exact-version customer notes", async () => {
    const [skill, communication, shipCommunication] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(userCommunicationPath, "utf8"),
      readFile(shipCommunicationPath, "utf8"),
    ]);
    const normalizedSkill = skill.replace(/\s+/g, " ");
    const normalizedCommunication = communication.replace(/\s+/g, " ");
    const normalizedShipCommunication = shipCommunication.replace(/\s+/g, " ");

    expect(normalizedSkill).toContain("concise **Latest customer notes**");
    expect(normalizedCommunication).toContain(
      "public release notes for the exact version handled by this run"
    );
    expect(normalizedCommunication).toContain(
      "Do not paste the full changelog, developer-only notes, signatures"
    );
    expect(normalizedCommunication).toContain(
      "A reconciled public release may have customer notes even when its production deployment is blocked"
    );
    expect(normalizedCommunication).toContain(
      "Render each customer note as a Markdown blockquote (`>`)"
    );
    expect(normalizedShipCommunication).toContain(
      "two to five practical notes summarized from the public notes"
    );
    expect(normalizedShipCommunication).toContain(
      "rather than another operational bullet"
    );
    expect(normalizedShipCommunication).toContain(
      "Omit it for internal-only or `release:none` work"
    );
  });

  test("GitLab integration cleanup accounts for every remote branch", async () => {
    const [skill, cleanup, gitlab] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(cleanupCompletionPath, "utf8"),
      readFile(gitlabProviderPath, "utf8"),
    ]);
    const normalizedSkill = skill.replace(/\s+/g, " ");
    const normalizedCleanup = cleanup.replace(/\s+/g, " ");
    const normalizedGitlab = gitlab.replace(/\s+/g, " ");

    expect(normalizedSkill).toContain(
      "complete the remote-branch reconciliation gate across every paginated branch before completion"
    );
    expect(normalizedSkill).toContain("Delete proven-obsolete remote branches");
    expect(normalizedCleanup).toContain(
      "union of the initial and final inventories"
    );
    expect(normalizedCleanup).toContain(
      "preserve the canonical target, protected branches, branches used by any open MR"
    );
    expect(normalizedCleanup).toContain(
      "Audit closed/unmerged branches separately from branches with no MR"
    );
    expect(normalizedCleanup).toContain("loop reconcile-remote-branches");
    expect(normalizedCleanup).toContain(
      "verifies with Git that the initial head is the merged head or its ancestor and that the target contains the merged head"
    );
    expect(normalizedCleanup).toContain(
      "the receipt cannot be recorded: the branch is already gone, so stop and report the branch, initial head, and MR to the user"
    );
    expect(normalizedCleanup).toContain(
      "Squash-merge projects, and GitLab rebase-merge projects whenever GitLab rebased the MR, always land there"
    );
    expect(normalizedCleanup).toContain(
      "Never recreate a deleted branch to make the ledger fit"
    );
    expect(normalizedCleanup).toContain(
      "never delete a branch on that basis without the user's explicit approval for that branch"
    );
    expect(normalizedCleanup).toContain(
      "never make that judgment yourself. Only when the user confirms the branch was superseded"
    );
    expect(normalizedCleanup).toContain(
      "every replacement is in the target and is not an ancestor of the deleted head"
    );
    expect(normalizedCleanup).toContain(
      "`loop reconcile-remote-branches` refuses a shallow clone"
    );
    expect(normalizedCleanup).toContain(
      "`loop reconcile-remote-branches` checks `target-contains-head` with Git: the deleted head must be present locally"
    );
    expect(normalizedCleanup).toContain(
      "Git cannot check `provider-diff-empty`; record it only from the provider's own compare result"
    );
    expect(normalizedCleanup).toContain(
      "When the check fails after the branch is already gone, ask the user whether its work shipped another way (supersession, below), or report it"
    );
    expect(normalizedCleanup).toContain(
      "that restores their work and is never a way to make the ledger fit"
    );
    expect(normalizedCleanup).toContain(
      "`loop end` refuses a detected GitLab integration/reconciliation run"
    );
    expect(normalizedGitlab).toContain(
      "`should_remove_source_branch` value as proof"
    );
    expect(normalizedGitlab).toContain(
      "paginate all branches again and record the final remote-branch reconciliation receipt"
    );
  });

  test("Sync is local-only and preserves unsafe checkout state", async () => {
    const [skill, sync] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(syncPath, "utf8"),
    ]);
    const normalizedSkill = skill.replace(/\s+/g, " ");
    const normalizedSync = sync.replace(/\s+/g, " ");

    expect(normalizedSkill).toContain(
      "A bare Sync request authorizes exact-target fetch and a guarded local update"
    );
    expect(normalizedSync).toContain(
      "Do not select an unrelated remote because it is alphabetically first"
    );
    expect(normalizedSync).toContain(
      "Dirty, conflicted, detached, or mid-operation"
    );
    expect(normalizedSync).toContain(
      "Fast-forward only to the refreshed target"
    );
    expect(normalizedSync).toContain(
      "Generic Sync never authorizes a force push or rewriting shared history"
    );
  });

  test("Ship communicates scope before mutation and review deltas after", async () => {
    const [skill, communication] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(shipCommunicationPath, "utf8"),
    ]);
    const normalizedSkill = skill.replace(/\s+/g, " ");
    const normalizedCommunication = communication.replace(/\s+/g, " ");

    expect(normalizedSkill).toContain(
      "before the first consequential Ship mutation, send a concise pre-ship brief in the same assistant turn"
    );
    expect(normalizedSkill).toContain(
      "this is an interruption window rather than a permission gate"
    );
    expect(normalizedSkill).toContain(
      "record it with `loop record-scope --receipt <change-plan.json>`"
    );
    expect(normalizedSkill).toContain(
      "`loop record-outcome --receipt <shipment-outcome.json>`"
    );
    expect(normalizedCommunication).toContain(
      "Do not push an early subset and audit the other worktrees afterward"
    );
    expect(normalizedCommunication).toContain(
      "show a short feature/outcome description, its branch or detached revision, and its source worktree"
    );
    expect(normalizedCommunication).toContain(
      "state that the run is proceeding and continue in the same assistant turn"
    );
    expect(normalizedCommunication).toContain(
      "Record the proposal's original reviewed head"
    );
    expect(normalizedCommunication).toContain(
      "If review caused no code or behavior change, say so explicitly"
    );
    expect(normalizedCommunication).toContain(
      "The final response then compares the pre-ship brief with the observed result"
    );
    expect(normalizedCommunication).toContain(
      "Open with what shipped, not with how it shipped"
    );
    expect(normalizedCommunication).toContain(
      "required even when no changelog entry was written"
    );
    expect(normalizedCommunication).toContain(
      "cannot answer “what is different now?” is incomplete"
    );
    expect(normalizedSkill).toContain(
      "A Ship receipt opens by naming the actual shipped change in plain language"
    );
  });

  test("user-facing messages default to simple language before technical evidence", async () => {
    const [skill, communication] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(userCommunicationPath, "utf8"),
    ]);
    const normalizedSkill = skill.replace(/\s+/g, " ");
    const normalizedCommunication = communication.replace(/\s+/g, " ");

    expect(normalizedSkill).toContain(
      "Lead with what happened, what it means for the user, and what happens next"
    );
    expect(normalizedSkill).toContain(
      "Keep most progress updates to one to three short sentences"
    );
    expect(normalizedCommunication).toContain(
      "The user usually needs the outcome and consequence, not the names of the internal mechanisms"
    );
    expect(normalizedCommunication).toContain(
      "Do not lead with controller, lease, ledger, manifest, digest"
    );
    expect(normalizedCommunication).toContain(
      "I’m reopening that run, applying only the setting you approved"
    );
    expect(normalizedCommunication).toContain("there; nothing will be shipped");
    expect(normalizedCommunication).toContain(
      "Put dense audit details last, under a clearly optional technical section"
    );
    expect(normalizedCommunication).toContain(
      "list every finding as its own concise bullet"
    );
    expect(normalizedCommunication).toContain(
      "Do not replace the list with an abstract count"
    );
    expect(normalizedCommunication).toContain(
      "make its primary file and line a clickable Markdown link"
    );
  });

  test("Emergency Ship keeps urgency separate from break-glass authority", async () => {
    const [skill, communication, deployment, runStateSchema] =
      await Promise.all([
        readFile(skillPath, "utf8"),
        readFile(shipCommunicationPath, "utf8"),
        readFile(deploymentPath, "utf8"),
        readFile(runStateSchemaPath, "utf8"),
      ]);
    const normalizedSkill = skill.replace(/\s+/g, " ");
    const normalizedCommunication = communication.replace(/\s+/g, " ");
    const normalizedDeployment = deployment.replace(/\s+/g, " ");

    expect(normalizedSkill).toContain(
      "Urgency can infer `expedited`; it never grants production authority or waives independent review"
    );
    expect(normalizedSkill).toContain(
      "Saved break-glass plus automatic production means “Ship” is enough"
    );
    expect(normalizedDeployment).toContain(
      "Emergency Ship is a narrow exception to the normal ordering"
    );
    expect(normalizedDeployment).toContain(
      "Do not create a second deployment merely because reconciliation produced a new Git revision"
    );
    expect(normalizedCommunication).toContain("`live-unreviewed`");
    expect(normalizedCommunication).toContain("`live-unreconciled`");
    expect(runStateSchema).toContain('"emergencyShipping"');
    expect(runStateSchema).not.toContain('"rawPrompt"');
  });

  test("migration automation always follows review and exact target binding", async () => {
    const [skill, migrationActions] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(migrationActionsPath, "utf8"),
    ]);
    const normalizedSkill = skill.replace(/\s+/g, " ");
    const normalizedActions = migrationActions.replace(/\s+/g, " ");

    expect(normalizedSkill).toContain(
      "Audit every detected migration before any apply"
    );
    expect(normalizedActions).toContain("auto-apply-reviewed-routine");
    expect(normalizedActions).toContain("auto-apply-reviewed");
    expect(normalizedActions).toContain("simple-changes migration decision");
    expect(normalizedActions).toContain("provider/project/environment target");
    expect(normalizedActions).toContain(
      "destructive or data-deleting, irreversible, unbounded, lock-heavy, target-mismatched, or unprotected changes"
    );
  });

  test("Active loops serialize integration while allowing claimed authors", async () => {
    const [skill, concurrency, cleanup, recovery] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(inventoryConcurrencyPath, "utf8"),
      readFile(cleanupCompletionPath, "utf8"),
      readFile(recoveryPath, "utf8"),
    ]);
    const normalizedSkill = skill.replace(/\s+/g, " ");
    const normalizedConcurrency = concurrency.replace(/\s+/g, " ");
    const normalizedCleanup = cleanup.replace(/\s+/g, " ");
    const normalizedRecovery = recovery.replace(/\s+/g, " ");

    expect(normalizedSkill).toContain(
      "start one active loop only after initialization returns `preLoopActionRequired: false`"
    );
    expect(normalizedSkill).toContain(
      "Start the loop before the first integration mutation"
    );
    expect(normalizedSkill).toContain("simple-changes prepare-agent");
    expect(normalizedSkill).toContain(
      "When an active loop assigns a new author into that same integration unit"
    );
    expect(normalizedSkill).toContain(
      "both run-prepared and independently claimed authors edit, generate, format, test, stage, and commit normally and concurrently"
    );
    expect(normalizedSkill).toContain(
      "Run only shared integration mutations through `loop exec`"
    );
    expect(normalizedSkill).toContain(
      "A busy lock blocks only the named short integration operation"
    );
    expect(normalizedRecovery).toContain(
      'use `loop recover --agent-id "$AGENT_ID"`'
    );
    expect(normalizedSkill).toContain(
      "Before merge, deployment, cleanup, and completion, run `loop verify`"
    );
    expect(normalizedConcurrency).toContain(
      "A second controller cannot replace an active lease"
    );
    expect(normalizedConcurrency).toContain(
      "It rejects any new unclaimed worktree, branch switch, incomplete preparation"
    );
    expect(normalizedConcurrency).toContain(
      "Until then, `loop guard`, `loop exec`, and completion fail closed"
    );
    expect(normalizedConcurrency).toContain(
      "the run has changed nothing yet, `loop end` closes it with an `abort-unmutated.json` receipt, and a fresh `loop start` takes a new baseline"
    );
    expect(normalizedConcurrency).toContain(
      "Record-scope accepts unrelated changes made after `loop start`: claimed authors' edits and commits, other branches, stashes, and late claimed worktrees"
    );
    expect(normalizedConcurrency).toContain(
      "or when the controller checkout or any unit source worktree differs from its loop-start branch, head, or content"
    );
    expect(normalizedSkill).toContain(
      "generate one non-mutating preview plan from the current inventory"
    );
    expect(normalizedCleanup).toContain(
      "one that owed a scope, recorded none, and changed nothing: finalization closes it instead of freezing its scope"
    );
    expect(normalizedConcurrency).toContain(
      "The author may keep editing and committing without a pause receipt"
    );
    expect(normalizedConcurrency).toContain(
      "Git already uses separate per-worktree indexes and atomic locks"
    );
    expect(normalizedConcurrency).toContain(
      "When a genuine integration lock is busy, wait or retry only that short shared operation"
    );
    expect(normalizedConcurrency).toContain(
      "treat it as a local harness/filesystem authorization failure"
    );
    expect(normalizedConcurrency).not.toContain(
      "Run local Git and repository commands through `loop exec`"
    );
    expect(normalizedConcurrency).toContain(
      "the same command validates and resumes the recorded preparation"
    );
    expect(normalizedConcurrency).toContain(
      "It refuses to adopt staged, unstaged, or untracked content"
    );
    expect(normalizedRecovery).toContain(
      "every recorded child/process group is inactive"
    );
    expect(normalizedConcurrency).toContain(
      "background descendants remain does not complete the guarded mutation"
    );
    expect(normalizedConcurrency).toContain(
      "An override is an exceptional user handoff, not a way to suppress the guard"
    );
    expect(normalizedRecovery).toContain("loop dispose-worktree");
    expect(normalizedRecovery).toContain("loop retire-absent-worktree");
    expect(normalizedRecovery).toContain(
      "proving it clean with zero unique commits"
    );
    expect(normalizedConcurrency).toContain(
      "The disposition permits only that opening worktree's absence"
    );
    expect(normalizedConcurrency).toContain(
      "target ref differs from the active lease's or, until finalization records the removal as completed, when its recorded target revision differs"
    );
    expect(normalizedConcurrency).toContain(
      "A removal recorded as completed keeps accepting the absence after the target moves"
    );
  });

  test("Parallel agents author in prepared worktrees and never integrate", async () => {
    const [skill, concurrency, spec] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(inventoryConcurrencyPath, "utf8"),
      readFile(specPath, "utf8"),
    ]);
    const normalizedSkill = skill.replace(/\s+/g, " ");
    const normalizedConcurrency = concurrency.replace(/\s+/g, " ");
    const normalizedSpec = spec.replace(/\s+/g, " ");

    expect(normalizedSkill).toContain(
      "the controller prepares every agent's worktree with `prepare-agent`"
    );
    expect(normalizedSkill).toContain(
      "the controller alone pushes, merges, and finalizes"
    );
    expect(normalizedSkill).toContain(
      "references/inventory-and-concurrency.md#parallel-agents"
    );
    expect(normalizedConcurrency).toContain("## Parallel agents");
    expect(normalizedConcurrency).toContain(
      "When the host cannot start agents or report their completion, author the units consecutively"
    );
    expect(normalizedConcurrency).toContain(
      "Give each unit a new agent ID that is never the controller's own, and require `created: true` from its first call"
    );
    expect(normalizedConcurrency).toContain(
      "Never let the host create an agent's checkout, including through its own worktree isolation"
    );
    expect(normalizedConcurrency).toContain(
      "preparation is an `unregistered-worktree` violation: it blocks every guarded operation and further `prepare-agent`"
    );
    expect(normalizedConcurrency).toContain(
      "first confirm the earlier agent has ended"
    );
    expect(normalizedConcurrency).toContain(
      "Reproduce checks inside the unit's registered worktree after its author has returned, never in a new checkout"
    );
    expect(normalizedConcurrency).toContain(
      "A delegated agent runs no `initialize` or `loop` command, push, provider call, merge, release, deployment, or cleanup"
    );
    // Scratch files are owned per agent: the brief names the author's own
    // `workDir`, and nothing outside it is the author's to delete.
    expect(normalizedSkill).toContain(
      'in your own `simple-changes workdir --agent-id "$AGENT_ID"` directory; delete nothing outside it'
    );
    expect(normalizedConcurrency).toContain(
      "and the `workDir` `prepare-agent` reported"
    );
    expect(normalizedConcurrency).toContain(
      "it deletes nothing outside that directory, including in a harness scratch directory it shares with the controller"
    );
    expect(normalizedConcurrency).toContain(
      "never delete by pattern, extension, or age in the work root, a harness scratch directory, or any other shared directory"
    );
    // Uncommitted work is preserved in Git; a loose copy lives only in the
    // agent's work directory with a manifest, never beside a checkout, and
    // the manifest keeps that directory when the run closes.
    expect(normalizedConcurrency).toContain(
      "Preserve uncommitted work in Git, not as loose copies"
    );
    expect(normalizedConcurrency).toContain(
      "When a file-level copy is unavoidable, it goes only in a `preservation-copy` directory at the top of your work directory, with a `manifest.json` in it"
    );
    expect(normalizedConcurrency).toContain(
      'Then make it read-only: `chmod -R a-w "$WORK_DIR/preservation-copy"`'
    );
    expect(normalizedConcurrency).toContain(
      "keep a work directory that holds `preservation-copy` and warn with its path instead of removing it; the CLI checks only that the directory is there, not what it holds"
    );
    expect(normalizedConcurrency).toContain(
      "It does not stop a process running as root: when a runtime running as root may close the run, commit the work to its own branch instead"
    );
    expect(normalizedConcurrency).toContain(
      "prove the target or a pushed branch contains the copied work"
    );
    // Worktrees go directly beside the primary, so none needs a parent
    // folder; Simple Changes never removes one, it only names empty folders
    // the older managed layout left.
    expect(normalizedConcurrency).toContain(
      "The worktree goes directly beside the primary checkout, at `.simple-changes-<repository>--<run>--<purpose>--<agent>`, so Git creates only that one directory and no parent folder"
    );
    expect(normalizedConcurrency).toContain(
      "The command refuses, creating nothing, when anything already holds that path or the branch name."
    );
    expect(normalizedConcurrency).toContain(
      "Worktrees an older runtime made under `.simple-changes-worktrees/<repository>/` keep working"
    );
    expect(normalizedConcurrency).toContain(
      "Create it directly beside the primary checkout, as `.simple-changes-<repository>--<name>`, so it needs no parent folder"
    );
    expect(normalizedConcurrency).toContain(
      "Simple Changes never removes a worktree's parent folder; cleanup names an empty folder left in the older `.simple-changes-worktrees/<repository>/` layout in its notes"
    );
    expect(normalizedConcurrency).toContain(
      "only when it is empty and you created it"
    );
    expect(normalizedConcurrency).toContain(
      "the controller confirms that the registered branch head equals the reported commit"
    );
    expect(normalizedConcurrency).toContain(
      "An agent never reviews a unit it authored"
    );
    expect(normalizedConcurrency).toContain(
      "A snapshot split across agents is not one baseline"
    );
    expect(normalizedSpec).toContain(
      "a host-created checkout is an unregistered worktree that blocks guarded operations"
    );
    expect(normalizedSpec).toContain(
      "inventory snapshots are never split across agents"
    );
  });

  test("Ready receipts and shipment holds coordinate without messaging", async () => {
    const [skill, concurrency, spec] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(inventoryConcurrencyPath, "utf8"),
      readFile(specPath, "utf8"),
    ]);
    const normalizedSkill = skill.replace(/\s+/g, " ");
    const normalizedConcurrency = concurrency.replace(/\s+/g, " ");
    const normalizedSpec = spec.replace(/\s+/g, " ");

    expect(skill).toContain("## Shipment holds");
    expect(normalizedSkill).toContain(
      "Agents in different harnesses coordinate shipments through the shared coordination directory without messaging each other."
    );
    expect(normalizedSkill).toContain(
      "add `--for merge`, `--for deploy`, or `--for migrations` so [shipment holds](#shipment-holds) gate that step"
    );
    expect(normalizedSkill).toContain(
      "Release another agent's hold only with the user's explicit approval, adding `--override-halt` for a halt."
    );
    expect(normalizedSkill).toContain(
      "Waive a `halt` only when the user explicitly approves overriding that exact hold."
    );
    expect(normalizedSkill).toContain(
      "record the receipt with `worktree release --ready-receipt <file>`; the active controller reads it without a message"
    );
    expect(normalizedConcurrency).toContain("## Ready-work receipts");
    expect(normalizedConcurrency).toContain("## Shipment holds");
    expect(normalizedConcurrency).toContain(
      "releases the claim as a completed-work `handoff` that records the receipted evidence, so an active loop that admitted the author keeps integrating"
    );
    expect(normalizedConcurrency).toContain(
      "never ship newer commits on an old receipt"
    );
    expect(normalizedConcurrency).toContain(
      "`ship` covers merges, deployments, and migrations; `deploy` covers deployments; `migrations` covers migration applies"
    );
    expect(normalizedConcurrency).toContain(
      "if merging the target deploys or migrates automatically, treat it as blocking and ask the user"
    );
    expect(normalizedConcurrency).toContain(
      "Publishing is a push, so follow [harness push authorization](harness-push-authorization.md)"
    );
    expect(normalizedConcurrency).toContain(
      "No hold is released by elapsed time."
    );
    expect(normalizedConcurrency).toContain(
      "A gate fails closed when published holds cannot be read, including when remotes exist but none is the target; pass `--local-only` only after the user agrees."
    );
    expect(normalizedConcurrency).toContain(
      "Holds never block `loop finalize`"
    );
    expect(normalizedConcurrency).toContain(
      "Another clone judges a published `--until-merged` hold only from that remote's copy of the branch, never from a same-named local branch"
    );
    expect(normalizedConcurrency).toContain(
      "it applies only while that controller holds control"
    );
    expect(normalizedSpec).toContain(
      "releases the claim as a completed-work handoff carrying that exact evidence so an active loop keeps integrating"
    );
    expect(normalizedSpec).toContain(
      "A hold ends only by its owner, by a user-approved release, or by `--until-merged` containment evidence, never by elapsed time."
    );
    expect(normalizedSpec).toContain(
      "Releasing or waiving another agent's shipment hold without user approval, or treating an unreadable published hold as absent."
    );
  });

  test("Queue and Sweep close queued for review, never merged, and delete nothing", async () => {
    const [cleanup, recovery, changeRequests] = await Promise.all([
      readFile(cleanupCompletionPath, "utf8"),
      readFile(recoveryPath, "utf8"),
      readFile(
        new URL(
          "../../../skills/simple-changes/references/change-requests.md",
          import.meta.url
        ),
        "utf8"
      ),
    ]);
    const normalizedCleanup = cleanup.replace(/\s+/g, " ");
    const normalizedRecovery = recovery.replace(/\s+/g, " ");

    expect(cleanup).toContain("### Queue and Sweep end queued, not merged");
    for (const sentence of [
      "A Queue or Sweep run never merges, so `loop finalize` does not hold it to a merged target or a clean primary checkout, and it deletes nothing: no checkout, branch, or file.",
      // Pushed means the remote says so, and the proposal is bound to the branch.
      "the remote itself confirms that its branch holds exactly the worktree's head",
      "A remote-tracking ref alone is not proof, and a remote that gives no answer, or has more than one push URL, keeps the run open.",
      "Its proposal is found without a flag from what `proposal record-authors` recorded for the pushed head",
      "the source branch it wrote beside the ledger must be this branch at this exact head, and the ledger must record the proposal's latest head as exactly that head, on a base the target contains. Exactly one such proposal is accepted.",
      "None, or several, keeps the run open with the command that settles it; `--queued-proposal <branch>=<id>` names one, and a named proposal must pass the same checks.",
      "Clean means more than status: every file is compared with the head itself, so an edit under an assume-unchanged or skip-worktree entry keeps the run open, and so does a comparison that cannot be read.",
      'Where the remote has nowhere to open a proposal, finalize with `--no-proposal "<why>"` instead; the receipt then reports each such branch as pushed without a proposal.',
      "a missing proposal there is unfinished work.",
      // What still keeps the run open.
      "Everything else still relinquishes the run with its blockers and exits nonzero:",
      "- uncommitted changes in a run-created worktree;",
      "- commits that are not pushed, including commits on the branch of a run-created worktree that is already gone;",
      "- a pushed branch the remote no longer holds at that head, or cannot confirm;",
      "- a pushed branch with no recorded proposal, with several, or with one recorded from another branch, at another head, or against another base;",
      "- a target that cannot be resolved, or that moved since `loop start` so that the branch no longer merges into it",
      "- an `--awaiting-user` pause.",
      "A Queue or Sweep run that did record a shipment scope, the only kind that can hold a unit, keeps the scoped rules below.",
      // Honest reporting.
      "`status: queued-for-review-not-merged`",
      "Report it as queued for review, never as merged, delivered, or shipped.",
      // Nothing is deleted.
      "**The primary checkout stays exactly as it is**, on its branch, with its uncommitted and untracked work: never stashed, reset, normalized, switched, or fast-forwarded, and never a blocker.",
      "**The run's own worktrees are kept**, with their branches, ignored files, and anything else in them, and each path is listed in `keptWorktrees`.",
      "Finalization removes none of them. It records each one so that a later Queue or Sweep start can move it to the Trash once its work is merged",
      "Until then it stays; Reconcile and `prune`, which ask first, can also remove it.",
      "A clean worktree or local branch the target already contains is not removed and does not block.",
      "Closing a Queue or Sweep run removes nothing",
    ]) {
      expect(normalizedCleanup).toContain(sentence);
    }
    expect(normalizedCleanup).not.toContain(
      "They stay until the owner asks to clean the repository"
    );
    expect(normalizedCleanup).not.toContain("alreadyQueued");
    expect(normalizedRecovery).toContain(
      "A relinquished Queue or Sweep run does not need a replan before the next request can start, including one an older runtime left behind."
    );
    expect(changeRequests.replace(/\s+/g, " ")).toContain(
      "the command also records which local branch the proposal came from, in `proposal-sources.json` beside the ledger, and finalization accepts the one proposal recorded from a pushed branch at its exact head. The branch is taken from `--head` when exactly one local branch points there; otherwise pass `--source-branch <branch>`. Record the authors again whenever the pushed head moves."
    );
  });

  test("A later Queue or Sweep start moves merged kept worktrees to the Trash, deletes nothing, and says how to get one back", async () => {
    const [cleanup, inventory, ultraSimple, readme] = await Promise.all([
      readFile(cleanupCompletionPath, "utf8"),
      readFile(inventoryConcurrencyPath, "utf8"),
      readFile(ultraSimpleModePath, "utf8"),
      readFile(readmePath, "utf8"),
    ]);
    const normalizedCleanup = cleanup.replace(/\s+/g, " ");
    const anchor =
      "#a-later-queue-or-sweep-start-moves-merged-kept-worktrees-to-the-trash";

    expect(cleanup).toContain(
      "### A later Queue or Sweep start moves merged kept worktrees to the Trash"
    );
    for (const sentence of [
      "A Queue or Sweep run cleans up one thing only, and deletes nothing to do it: its start moves to the Trash the worktrees earlier Queue and Sweep runs kept, once their work is merged",
      // Reversible, not provable.
      "Kept worktrees do not pile up, and nothing is deleted to make that so.",
      "A mistake is undone by moving the folder back, so the checks below are the reasonable ones, not a proof that nothing in the folder could ever matter.",
      // The record: the mark from prepare-agent, and the target binding.
      "`prepare-agent` marks each worktree it creates for a Queue or Sweep run with a registration ID in the worktree's private Git directory (`<git common dir>/worktrees/<name>/simple-changes-queued-worktree`).",
      "it records each worktree it kept in `queued-worktrees/<run-id>.json` beside the loop state (`evals/schemas/queued-worktrees.schema.json`), a file of its own that older runtimes never open.",
      "Closing a run never writes one, so a checkout made again at the same path, before or after the run closes, has no ID and is never recorded or moved. Neither is a worktree an earlier version prepared;",
      "A web address loses its user name and password. An SSH address keeps its user name, because the same path can be another repository for another user, and is refused with a password. A `<helper>::<address>` form, an unknown scheme, a query or fragment, and a relative path are not recorded at all.",
      "A target that is not one branch on exactly one remote, or whose remote has more than one fetch address or an address that cannot be recorded safely, cannot be bound.",
      "An entry without the ID or the binding is not valid and authorizes nothing.",
      // Placement: a validated fresh start, before the baseline.
      "It runs under the start's locks, after the start is validated (controller session, existing run, target, provider inventory) and before the lease records its baseline, so a refused start moves nothing.",
      "No other mode does this, and neither does a start that returns a run that already exists.",
      "The result is in the command's output as `earlierQueuedWorktrees`, with `movedToTrash`, `kept`, and `notes`, even when all three are empty.",
      // Check, then move, one at a time.
      "Each worktree is taken alone: every check below runs for it on a fresh read immediately before it is moved, and only then is the next one looked at.",
      "A checkout made again at the same path and branch has no such ID; its record is dropped and it is never moved.",
      "The start asks the recorded address for the recorded ref with `git ls-remote`, once for each target.",
      "A remote-tracking ref is never the proof, and neither is the target a later run selects. No answer keeps the worktree.",
      "with an empty `--refmap=`; only objects arrive, and no local ref, remote-tracking ref, or `FETCH_HEAD` changes.",
      "every path its commits touched has exactly the same bytes and mode there (`proveExactByteTargetContainment`, over a nonempty set of paths). Patch IDs are never used: they ignore whitespace.",
      "The proof is run again on the last look, and replacement objects are ignored.",
      "Git's own fresh status shows no uncommitted change and no untracked file. Files Git ignores, such as installed packages, build output, and local settings, do not keep it: they go to the Trash with the folder.",
      "including a `sequencer` directory left by an interrupted multi-commit cherry-pick or revert and an unfinished notes merge",
      // Bounded network.
      "The two remote commands are the only ones that reach the network, and each stops after 30 seconds. Every other Git command here runs with lazy fetching off (`GIT_NO_LAZY_FETCH`)",
      // The move itself.
      "on macOS 15 or later through `/usr/bin/trash`, or into the folder `SIMPLE_CHANGES_TRASH_DIR` names when that is set.",
      "Any other computer has no Trash this can check, so the worktree is kept and reported; nothing ever falls back to deleting.",
      "If the Trash refuses, the worktree is exactly as it was and is listed in `kept`.",
      "is moved into the folder as `.simple-changes-git-worktree`. Git then no longer lists a worktree whose folder is missing and no longer counts its branch as checked out, and no later `git worktree prune` can delete that directory.",
      "**The branch is never deleted**, at the start or at finalization: this release has no automatic branch deletion for Queue or Sweep.",
      "Nothing here runs `git worktree remove` or `git branch -D`, and the only file it ever deletes is its own record file.",
      "An entry with `trashed` is never acted on again, so a folder someone put back stays put; the entry is dropped after 30 days.",
      // Getting it back.
      "Move the folder from the Trash back to its old path, then move `<path>/.simple-changes-git-worktree` back to the recorded Git directory, making its parent `worktrees` folder first if Git has removed it.",
      "If the folder is put somewhere else, run `git worktree repair <new path>` from the primary checkout afterwards.",
      // Reporting.
      "A worktree that is not merged yet simply waits and is not mentioned.",
      "tell the owner once, in plain words: the old copy is in the Trash, nothing was deleted, and it can be put back.",
      "A failure after a move never stops the start: if the repository cannot be read again, the lease is built from the inventory read before, without the moved worktrees.",
      "Nothing here refuses or fails the start.",
    ]) {
      expect(normalizedCleanup).toContain(sentence);
    }
    // The design that deleted is gone from the reference.
    for (const removed of [
      "removeProvenWorktrees",
      "The local branch is deleted only when",
      "This copy holds files Git ignores",
    ]) {
      expect(normalizedCleanup).not.toContain(removed);
    }
    expect(cleanup).toContain(`([below](${anchor}))`);
    expect(inventory.replace(/\s+/g, " ")).toContain(
      "A fresh Queue or Sweep start first moves to the Trash the worktrees that earlier Queue and Sweep runs kept and whose work is merged, before it records this baseline"
    );
    expect(inventory).toContain(`cleanup-and-completion.md${anchor}`);
    expect(ultraSimple.replace(/\s+/g, " ")).toContain(
      '**Old copies.** Each change you send for review gets its own separate copy of the project on this computer. Once that change has been added to the project, a later request moves the copy to the Trash by itself and deletes nothing. Say so once, in one line: "I moved an old copy of the project to the Trash, because its change is already in the project. Nothing was deleted, and I can put it back if you need it."'
    );
    const normalizedReadme = readme.replace(/\s+/g, " ");
    for (const sentence of [
      "**Moving merged worktrees to the Trash at a Queue or Sweep start.**",
      "Nothing is deleted: there is no `git worktree remove` and no branch deletion, and the branch stays.",
      "unless `SIMPLE_CHANGES_TRASH_DIR` names a folder to use instead, every worktree is kept.",
    ]) {
      expect(normalizedReadme).toContain(sentence);
    }
    expect(readme).toContain(`cleanup-and-completion.md${anchor}`);
  });

  test("Controllers finalize before replying, and a turn-end guard backs the rule", async () => {
    const [skill, cleanup, spec] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(cleanupCompletionPath, "utf8"),
      readFile(specPath, "utf8"),
    ]);
    const normalizedSkill = skill.replace(/\s+/g, " ");
    const normalizedCleanup = cleanup.replace(/\s+/g, " ");
    const normalizedSpec = spec.replace(/\s+/g, " ");

    expect(normalizedSkill).toContain(
      'add `--awaiting-user "<question>"` once per question: the run pauses, records the questions, exits zero, and resumes with `loop start --mode resume` after the answer'
    );
    expect(normalizedSkill).toContain(
      "When initialization reports `turnEndGuard` as not installed or outdated, offer once to install it with its `installCommand`"
    );
    expect(normalizedSkill).toContain(
      "It is persistent harness configuration, so ask first; declining changes nothing."
    );
    expect(normalizedSkill).toContain("`runtimeFreshness` as `behind-target`");
    expect(normalizedSkill).toContain(
      "When it reports `scratchFileRule` or `reviewLoopRule` as `stale`, offer once to run its `refreshCommand`."
    );
    expect(cleanup).toContain("## Turn-end guard");
    expect(normalizedCleanup).toContain(
      "if the agent tries to stop again, it only warns, so it never traps a session"
    );
    expect(normalizedCleanup).toContain(
      "Do not use it for questions about later work."
    );
    expect(normalizedCleanup).toContain(
      "do not finalize a run your running subagent drives."
    );
    expect(normalizedCleanup).toContain(
      "a still-running command never excuses a later lease write. If the session also controls a run of its own, the hook still blocks and names both. Once the subagent finishes, or its run goes stale, the hook blocks the parent again until the run is finalized. Workflow agents are not excused yet, and an unreadable, oversized, or slow transcript scan blocks."
    );
    expect(normalizedCleanup).toContain(
      "only if no parent command and no other running subagent ever used that ID; give each agent its own ID. At least one of them must have run in the run's checkout or one of its worktrees"
    );
    expect(normalizedCleanup).toContain(
      "A `$NAME` value counts as literal when the same command assigns NAME exactly once, as a plain token (no space, quote, shell operator, or leading `-`) that starts and ends an unconditional top-level statement, before using it"
    );
    expect(normalizedCleanup).toContain(
      "the blocking message says which condition failed and, unless control visibly moved back to this session, asks the session to wait for that agent instead of finalizing"
    );
    expect(normalizedSpec).toContain(
      "A live run that a still running background subagent of the same session drives only advises."
    );
    expect(normalizedSpec).toContain(
      "`loop finalize --awaiting-user` pauses a run for a user decision"
    );
    expect(normalizedSpec).toContain(
      "A running session process alone never keeps an idle run live."
    );
    expect(normalizedSpec).toContain(
      "Initialization reports whether the hook is installed and never installs it."
    );
  });

  test("SPEC.md stays bound to the skill it specifies", async () => {
    const [skill, spec] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(specPath, "utf8"),
    ]);
    const normalizedSpec = spec.replace(/\s+/g, " ");
    for (const heading of [
      "## Triggers",
      "## Non-triggers",
      "## Inputs",
      "## Outputs",
      "## Guarantees",
      "## Forbidden behaviors",
    ]) {
      expect(spec).toContain(heading);
    }
    // Remote-branch deletion proofs must match the runtime's verified set.
    for (const guarantee of [
      "or with Git-verified merged-head ancestry when the same MR was open at the opening head and merged at a descendant",
      "`target-contains-head` is verified with Git (exact ancestry or full per-commit patch equivalence, whose patch IDs ignore whitespace) when the receipt is recorded",
      "and without provider evidence of an empty diff, may close only with an explicitly user-approved supersession",
      "explicitly user-approved supersession naming the deleted head, a reason, and replacement target commits",
    ]) {
      expect(normalizedSpec).toContain(guarantee);
    }
    // Every request mode the skill classifies must be specified.
    const modeTable = skill.match(MODE_TABLE_PATTERN);
    expect(modeTable).not.toBeNull();
    const modes = [...(modeTable?.[0] ?? "").matchAll(MODE_ROW_PATTERN)]
      .map((match) => match[1])
      .filter((mode): mode is string => Boolean(mode) && mode !== "Mode");
    expect(modes.length).toBeGreaterThanOrEqual(9);
    for (const mode of modes) {
      expect(normalizedSpec.toLowerCase()).toContain(mode.toLowerCase());
    }
    // Guarantees that the skill and code rely on must not silently disappear.
    for (const guarantee of [
      "Existing and concurrent work is preserved unless ownership and scope are proven",
      "Write-capable integration modes hold one atomic integration-controller lease",
      "A worktree owner can persist an opaque local claim",
      "A claim is released by its owner, by a proceeding completed-work handoff for that checkout, or by finalization evidence",
      "no claim is released by elapsed time or by guessing its owner",
      "Completed-work handoff cannot mutate while readiness confirmation is pending",
      "Harness automation is capability-gated",
      "A required changelog update blocks loop creation until Simple Changelogs owns and records the user's disposition",
      "the controller checkout and every unit source worktree at their exact loop-start branch, head, and content digest",
    ]) {
      expect(normalizedSpec).toContain(guarantee);
    }
    // The readiness question is one contract in three places.
    expect(normalizedSpec).toContain("completed-work handoff");
    expect(skill.replace(/\s+/g, " ")).toContain(
      "Is this ready for Simple Changes, or do you want more changes first?"
    );
  });

  test("Codex metadata names the skill and keeps it model-invoked", async () => {
    const [skill, metadata] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(codexMetadataPath, "utf8"),
    ]);
    const parsed = YAML.parse(metadata) as {
      interface?: Record<string, unknown>;
      policy?: unknown;
    };
    expect(parsed.interface?.display_name).toBe("Simple Changes");
    expect(String(parsed.interface?.short_description).length).toBeLessThan(65);
    expect(String(parsed.interface?.default_prompt)).toStartWith(
      "Use $simple-changes to "
    );
    // Model-invoked in both harnesses: no Codex policy block, and no Claude
    // Code disable-model-invocation.
    expect(parsed.policy).toBeUndefined();
    expect(skill).not.toContain("disable-model-invocation");
  });

  test("every message says less, asks less, and keeps unblocked work moving", async () => {
    const [skill, communication, concurrency, shipCommunication] = (
      await Promise.all([
        readFile(skillPath, "utf8"),
        readFile(userCommunicationPath, "utf8"),
        readFile(inventoryConcurrencyPath, "utf8"),
        readFile(shipCommunicationPath, "utf8"),
      ])
    ).map((text) => text.replace(/\s+/g, " "));

    expect(skill).toContain(
      "Say each thing once, ask only what the user must decide, and let a pending decision block only its own unit"
    );
    for (const rule of [
      "Send a message only when the reader would do or think something different after reading it",
      "what you are about to do, when you can do it and report the result",
      "a caution or boundary already stated in this conversation",
      "Do not ask what the request, saved policy, or repository evidence already answers",
      "Do not ask permission for work that is already authorized, and do not ask whether to continue",
      "Do not ask the same thing twice while nothing has changed",
      "Ask independent decisions that are already known together, instead of one per turn",
      // Batching never overrides a guided setup's one question at a time.
      "A guided setup or walkthrough still asks [one question at a time](onboarding.md#question-presentation-contract)",
      "A decision one unit is waiting on blocks that unit and nothing else",
      "Only work that needs the answer, or that the answer could undo, waits",
      "End a turn on a question only when nothing else can proceed",
      "When the answer arrives, resume the waiting unit only",
      // Keeping work moving never loosens how a run closes or a unit is held.
      "The run still closes by the [turn-end rules](cleanup-and-completion.md#turn-end-guard), and a unit left out of a shipment is still [held](focused-units.md#held-unit) with the user's approval",
    ]) {
      expect(communication).toContain(rule);
    }
    // Agent-to-agent messages are briefs, and reviewers get no conclusions.
    for (const rule of [
      "is a brief for a reader who has none of your context",
      "**Goal:**",
      "**Scope:**",
      "**Decided:**",
      "**Boundary:**",
      "**Return:**",
      "never your conclusion: a reader handed a hypothesis tends to return it confirmed",
      "Treat a returned report as evidence, not proof",
      "Never pass on authority you were not given, and never reword an approval",
    ]) {
      expect(communication).toContain(rule);
    }
    expect(concurrency).toContain(
      "[messages to other agents](user-communication.md#messages-to-other-agents)"
    );
    expect(shipCommunication).toContain(
      "a decision one unit is waiting on never stops the rest of the shipment"
    );
  });

  test("Ultra-Simple Mode changes the words and the questions, never the authority", async () => {
    const [
      skill,
      mode,
      onboarding,
      setupAndPolicy,
      migrations,
      communication,
      changeRequests,
      shipCommunication,
    ] = (
      await Promise.all([
        readFile(skillPath, "utf8"),
        readFile(ultraSimpleModePath, "utf8"),
        readFile(onboardingPath, "utf8"),
        readFile(setupAndPolicyPath, "utf8"),
        readFile(
          new URL(
            "../../../skills/simple-changes/references/migrations-and-high-risk-actions.md",
            import.meta.url
          ),
          "utf8"
        ),
        readFile(userCommunicationPath, "utf8"),
        readFile(
          new URL(
            "../../../skills/simple-changes/references/change-requests.md",
            import.meta.url
          ),
          "utf8"
        ),
        readFile(shipCommunicationPath, "utf8"),
      ])
    ).map((text) => text.replace(/\s+/g, " "));

    expect(skill).toContain(
      "Under `communication.style: ultra-simple`, follow [Ultra-Simple Mode](references/ultra-simple-mode.md)"
    );

    // Setup is unchanged by the mode: onboarding only points at it.
    for (const copy of [
      "Setup is the same under [Ultra-Simple Mode](ultra-simple-mode.md), said in its words.",
      "After any of these choices is saved, the mode can be added with `setup --communication ultra-simple`.",
      "**Ship when approved** with **Deploy automatically** is what [Ultra-Simple Mode calls Autopilot](ultra-simple-mode.md#autopilot)",
    ]) {
      expect(onboarding).toContain(copy);
    }
    for (const copy of [
      "The mode does not change setup.",
      "the same choices, the same receipt, and the same confirmation before anything is saved, said in this mode's words when the mode is already in effect",
      "Nothing is chosen for the person because the mode is on.",
      "Inside setup, the path the owner chose decides what is asked.",
      // Turning the mode on is a one-file command.
      "simple-changes setup --communication ultra-simple --scope repository --confirm",
      "it is the project's default: teammates get the mode with no setup of their own, unless their own setting says otherwise",
    ]) {
      expect(mode).toContain(copy);
    }

    for (const rule of [
      "It is a display preference, never a permission.",
      "Never introduce a tool term.",
      "One answer in detail does not turn the mode off.",
      // The word rule never hides what an approval is bound to.
      "show the exact evidence the standard mode requires beside the plain question, revisions included",
      "Ask only when the answer changes what happens and nothing saved or said already answers it.",
      // The saved questions preference and required stops still govern.
      "**At major steps** keeps its confirmations, and **Don't interrupt me** means work that lacks permission is skipped and reported, not asked about",
      "Everything `initialize` requires is still presented, in plain words and before the run changes anything",
      "its required answers first, then any recommended change with the current and the proposed setting, then what matters in a line and every choice the standard notice offers, each under a short label of its own",
      "**Carry on**, **Quick tour**, **Full tour**, **Release notes**, or **Decide later**?",
      "the one-time turn-end guard offer, in one line the person can decline",
      "An offer to refresh a note in the person's own agent instruction files is not made in this mode: mention it only under Details.",
      "Never ask twice for the same thing while nothing has changed",
      // Upload permission comes from the person, never from a harness prompt.
      "When the saved setting is to ask before uploads, the person is the one who answers, in this conversation.",
      'A request to send a change for review, such as "put this up", is that answer for one upload: the change\'s own separate copy, sent for review.',
      "no upload ever goes straight onto the main version without a yes that names it",
      "A prompt from the computer is extra, never a substitute",
      // Without a review link nothing is added to the project.
      "do not add it to the project, with or without [Autopilot](#autopilot), until a review link exists or the owner says to add it without one",
      'End that run with `loop finalize --no-proposal "<what is missing>"`, which closes it as sent without a review link. Where the host can open review links, a change sent without one keeps the run open instead.',
      // The brief keeps its timing, its scope, and the reviewer.
      "it is sent before the first step that changes anything shared, it presents the recorded scope, and it names the reviewer as the standard brief does: the agent, its model and effort, whether it must differ from the author, and the setting that chose it with the file it is saved in",
      "This project's review setting asks > for that (`<path>/.simple-changes-authoring.json`).",
      // The three finished states, and honesty about what was checked.
      "Open with one of these labels and no other",
      "Ready for review: the new pricing table. `<link>`. Checks passed. Nothing is live.",
      "Added to the project: the new pricing table, approved at `<link>`. Nothing is live yet.",
      "Live: the new pricing table, at `<address>`. `<the check that ran>` confirms it.",
      "Name the check that really ran, such as opening the live page or a request to the live service; never claim one that did not.",
      "A run that finished only part of the request never uses a finished label for all of it.",
      "Report a preview that exists; never create one or promise one.",
      "show a before and after picture of it in the message",
      "> This would remove saved addresses from the live store. I've left them alone. > Should I prepare a version that keeps them?",
      "> I couldn't confirm the live database backup, so I didn't change the > database. Your review link is ready.",
      // Database authority stays exactly where it was.
      'The mode itself, "ship it", "handle it", and "do whatever it takes" are never database permission.',
      "Name all three parts of the target, because the saved permission is bound to all three.",
      "Offer it only when the audit classed this update as routine, the exact target was observed, and saved setup is not `never`.",
      "Should I handle checked, low-risk updates like this on > `<provider>`: `<project>` / `<environment>` from now on?",
      "It never selects the wider `auto-apply-reviewed` tier",
      "A single one-time apply is not part of this question: the guarded apply runs only under a saved setting.",
      "The same update on any other target asks.",
      "A request that stops at review applies nothing and offers nothing.",
      'There is no "apply anyway".',
      "Backfills and repairs keep their own separate permission.",
      // What the mode can never do.
      "grants no push, merge, go-live, database, or cleanup permission beyond what saved setup and the request already give",
      "A quiet interface never skips a safety or cleanup question.",
      "Blocked, partial, and failed work is named as such.",
    ]) {
      expect(mode).toContain(rule);
    }

    // Autopilot is a name for existing settings, and a permission of its own.
    for (const rule of [
      "Autopilot is the plain name for two settings Simple Changes already has: the **Ship when approved** finish with **Deploy automatically**.",
      // It reaches only work that reaches Ship, and removes one question.
      'A request that asks for less, such as "put this up", still stops where it says.',
      // Handed-over work starts when the saved handoff setting lets it.
      "So is finished work handed over with no other instruction, when the saved [handoff setting](setup-and-policy.md#completed-work-handoff-checkpoint) lets it start: after the person confirms it is ready, after they say so themselves, or straight away when handoff is automatic.",
      "`<after you confirm > it's ready | once you tell me it's ready | as soon as it's built and > checked, without asking>`",
      "The handoff setting still decides when finished work is handed over.",
      // The shipping order decides what precedes going live, break-glass included.
      "Under a saved break-glass order a Ship request can go live before the second look.",
      "never promise a second look first to a project that saved break-glass",
      "It is a permission, not a way of talking, so it is separate from this mode and never part of it.",
      'Nothing turns it on by implication: not Ultra-Simple Mode, not "ship it", not urgency.',
      "it takes effect on each computer only after that person confirms the saved setup there through `setup`, because a project file alone never grants permission to deploy",
      "Autopilot removes one question, the one about going live, and nothing else.",
      "A saved **At major steps** setting still confirms each major step.",
      "Database changes follow the saved database setting and the section above.",
      "Break-glass shipping is a different, advanced choice and is never offered under this name.",
    ]) {
      expect(mode).toContain(rule);
    }

    for (const rule of [
      "It writes that one file and refuses any other setup option in the same command",
      "and never rewrites one holding members this version does not know",
      "The personal file outranks the repository's, unlike policy, because the style grants nothing",
      "in any layer, is listed in `communication.errors` and skipped",
      "no rule may read it to decide what is allowed",
    ]) {
      expect(setupAndPolicy).toContain(rule);
    }
    expect(migrations).toContain("the mode itself authorizes nothing");
    // The say-less rules never loosen a saved questions preference.
    expect(communication).toContain(
      "The saved `questions` preference decides how much that is, and these rules never loosen it: under **At major steps** confirm each consequential step even when it is authorized, and under **Don't interrupt me** skip what lacks authority and report it at the end."
    );
    // Preview links and pictures are reported when they exist, for everyone.
    expect(communication).toContain(
      "When the host built a preview deployment for the exact proposed revision, give its link beside the proposal's; report one that exists, and never create or promise one."
    );
    expect(communication).toContain("Neither ever delays the report.");
    expect(changeRequests).toContain(
      "without one, name a branch you create `<kind>/<short-outcome>`, such as `fix/contact-form-email`, and never rename a branch that already exists. Naming is a convention, not a setting."
    );
    expect(shipCommunication).toContain(
      "the brief keeps this timing and content, the recorded scope and the reviewer included"
    );
  });
  test("reviewed receipts judge their reviewer by agent instance", async () => {
    const reference = (name: string): Promise<string> =>
      readFile(
        new URL(
          `../../../skills/simple-changes/references/${name}`,
          import.meta.url
        ),
        "utf8"
      ).then((text) => text.replace(/\s+/g, " "));
    const [lineage, units, review] = await Promise.all([
      reference("replacement-lineage.md"),
      reference("focused-units.md"),
      reference("review-and-merge.md"),
    ]);
    expect(review).toContain(
      "The same rule decides the reviewer of a [reviewed replacement lineage](replacement-lineage.md#remove-a-reviewed-replaced-checkout) and of a [preserved-source override](focused-units.md#preserved-source-override) or handoff, where the controller counts as well as the authors."
    );
    expect(lineage).toContain(
      "Pass `--reviewer-instance <json|@file>` with the identity the reviewer reported"
    );
    expect(lineage).toContain(
      "The same instance under another agent ID refuses with `reviewer-not-independent`."
    );
    expect(lineage).toContain(
      "The declared author, an unattested commit, and a claim made with no session carry no identity record and stay under the agent-ID rules alone."
    );
    expect(lineage).toContain(
      "The approver is the user, who has no agent instance, so only the agent-ID rules apply to it."
    );
    expect(units).toContain(
      "Each unit with an override or a handoff also carries `reviewerInstance`"
    );
    expect(units).toContain(
      "An outcome recorded with an override or handoff before 0.34.0 has no record and blocks completion with `independence-unproven`."
    );
    expect(units).toContain(
      "the record is never attached afterwards and the identical receipt refuses: get a new review and approval, then record the outcome again."
    );
    expect(units).toContain(
      "any other content at that path, another identity or an invalid record, refuses and is never replaced."
    );
    expect(units).toContain(
      "an approval given after the review, by someone other than either or the reviewer"
    );
    expect(units).toContain(
      "a reviewer who is neither the controller, the owner, nor an attested author of the copy commit"
    );
  });
});
