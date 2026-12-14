import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "bun";
import { pairedMobileDecision } from "../../../skills/simple-changes/scripts/lib/paired-mobile.ts";
import { createTestRepository, git, type TestRepository } from "./helpers.ts";

const temp: TestRepository[] = [];
afterEach(() => {
  for (const repo of temp.splice(0)) {
    repo.cleanup();
  }
});
const setup = () => {
  const repo = createTestRepository();
  temp.push(repo);
  const { root } = repo;
  const sourceCommit = git(root, ["rev-parse", "HEAD"]);
  const version = "1.2.3";
  const handoff = {
    feature: "paired-mobile-v1",
    mobile: {
      android: { build: "203" },
      ios: { build: "7" },
      mode: "paired",
      sourceCommit,
      version,
    },
    web: "independent",
  };
  const evidence = {
    android: {
      build: "203",
      receipt: "receipt-android",
      sourceCommit,
      status: "submitted",
      version,
    },
    ios: {
      build: "7",
      receipt: "receipt-ios",
      sourceCommit,
      status: "approved",
      version,
    },
  };
  const policy = join(root, ".simple-changelogs.json");
  writeFileSync(
    policy,
    JSON.stringify({
      distribution: "mobile",
      pairedMobile: true,
      schemaVersion: 1,
    })
  );
  git(root, ["add", ".simple-changelogs.json"]);
  git(root, ["commit", "-m", "Set opt-in"]);
  handoff.mobile.sourceCommit = git(root, ["rev-parse", "HEAD"]);
  evidence.android.sourceCommit = handoff.mobile.sourceCommit;
  evidence.ios.sourceCommit = handoff.mobile.sourceCommit;
  const run = (input?: unknown) => pairedMobileDecision(root, handoff, input);
  return { evidence, handoff, policy, repo, root, run };
};

test("paired-mobile checks the exact joint source and version; no implicit activation", () => {
  const { run, evidence, handoff, policy, root } = setup();
  const { release } = run();
  expect(run(evidence).action).toBe("hold");
  const exception = {
    approved: true,
    approvedBy: "owner",
    catchUp: "Recheck tomorrow",
    platform: "ios",
    reason: "Emergency",
    releaseId: release.releaseId,
    urgent: true,
  };
  expect(run({ ...evidence, exception }).action).toBe("urgent-split");
  evidence.ios.status = "live";
  expect(run({ ...evidence, exception }).action).toBe("catch-up");
  expect(run({ ...evidence }).action).toBe("investigate-unapproved-split");
  expect(() =>
    run({ ...evidence, exception: { ...exception, catchUp: "" } })
  ).toThrow();
  handoff.mobile.android.build = "204";
  expect(() => run({ ...evidence, exception })).toThrow();
  evidence.android.build = "204";
  expect(() => run({ ...evidence, exception })).toThrow();
  evidence.android.status = "approved";
  expect(run(evidence).action).toBe("release-pair");
  evidence.android.status = "live";
  expect(run(evidence)).toMatchObject({
    action: "complete",
    complete: true,
    web: "independent",
    writeAuthorized: false,
  });
  evidence.android.version = "1.2.4";
  expect(() => run(evidence)).toThrow();
  handoff.mobile.sourceCommit = "b".repeat(40);
  expect(() => run()).toThrow();
  for (const setting of [
    { distribution: "web", pairedMobile: true },
    { distribution: "full" },
  ]) {
    writeFileSync(policy, JSON.stringify({ schemaVersion: 1, ...setting }));
    git(root, ["commit", "-am", "Change policy"]);
    expect(() => run()).toThrow("not opted");
  }
});

test("paired-mobile CLI reads evidence and never writes", () => {
  const { root, handoff, evidence, repo } = setup();
  const receipt = join(repo.base, "receipt.json");
  const store = join(repo.base, "store.json");
  writeFileSync(receipt, JSON.stringify(handoff));
  evidence.ios.status = "built";
  evidence.android.status = "built";
  writeFileSync(store, JSON.stringify(evidence));
  const before = git(root, ["status", "--porcelain"]);
  const result = spawnSync([
    process.execPath,
    resolve(
      import.meta.dir,
      "../../../skills/simple-changes/scripts/simple-changes.ts"
    ),
    "paired-mobile",
    "--repo",
    root,
    "--changelog-receipt",
    receipt,
    "--provider-receipt",
    store,
    "--json",
  ]);
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({
    action: "submit-pair",
    complete: false,
    writeAuthorized: false,
  });
  expect(git(root, ["status", "--porcelain"])).toBe(before);
});
