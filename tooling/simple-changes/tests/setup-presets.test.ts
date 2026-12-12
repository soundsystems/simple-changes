import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "bun";
import { writeCommunication } from "../../../skills/simple-changes/scripts/lib/communication.ts";
import { presetPolicy } from "../../../skills/simple-changes/scripts/lib/full-self-drive.ts";
import {
  DEFAULT_POLICY,
  writePolicyFile,
  writeRepositoryPolicyTrustReceipt,
} from "../../../skills/simple-changes/scripts/lib/policy.ts";
import {
  writeInstructionPointer,
  writeScratchFileRule,
} from "../../../skills/simple-changes/scripts/lib/repository-instructions.ts";
import { animatedTerminal } from "../../../skills/simple-changes/scripts/lib/setup-splash.ts";
import {
  setupHasRepository,
  withPersonalSetupLock,
  withSetupTransaction,
} from "../../../skills/simple-changes/scripts/lib/setup-transaction.ts";
import { createTestRepository, writeFixture } from "./helpers.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const remove of cleanup.splice(0)) {
    remove();
  }
});
const cli = resolve(
  import.meta.dir,
  "../../../skills/simple-changes/scripts/simple-changes.ts"
);
const fixture = () => {
  const { root, base, cleanup: remove } = createTestRepository();
  cleanup.push(remove);
  const config = join(base, "config");
  const run = (args: string[], directory = root) => {
    const result = spawnSync(
      [process.execPath, cli, ...args, "--json", "--repo", directory],
      {
        env: {
          ...process.env,
          CI: "1",
          SIMPLE_CHANGES_CONFIG_DIR: config,
          SIMPLE_CHANGES_SKILL_ROOTS: "",
        },
        stderr: "pipe",
        stdin: "ignore",
        stdout: "pipe",
      }
    );
    const output = result.stdout.toString();
    return {
      code: result.exitCode,
      data: output ? JSON.parse(output) : null,
      message: result.stderr.toString(),
    };
  };
  return {
    base,
    common: join(root, ".git"),
    config,
    path: join(root, ".simple-changes.json"),
    root,
    run,
    style: join(root, ".simple-changes-communication.json"),
  };
};
const install = (root: string) => {
  const provider = join(root, "skills/simple-changelogs");
  writeFixture(root, "skills/simple-changelogs/SKILL.md", "Simple Changelogs");
  writeFixture(
    provider,
    "changelog-provider.json",
    JSON.stringify({
      distribution: "full",
      provider: "simple-changelogs",
      receiptVersions: [1],
      requestVersions: [1],
      schemaVersion: 1,
    })
  );
  for (const script of ["setup", "handoff", "lib/full-self-drive"]) {
    writeFixture(provider, `scripts/${script}.ts`, "");
  }
  return provider;
};

test("quick start previews then saves the advertised choices, only once", () => {
  const { run, path, style, root, common } = fixture();
  const args = ["setup", "--quick-start"];
  expect(run(args).data.written).toBe(false);
  expect(existsSync(style)).toBe(false);
  install(root);
  const result = run([...args, "--confirm"]);
  expect(result.data.summary).toContain("Delegate changelogs");
  expect(result.data.policy).toMatchObject({
    changelogHandling: "delegate-if-available",
    defaultFinish: "open-change-request",
    gitPushAuthorization: "ask",
    productionDeploy: "ask",
  });
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(result.data.policy);
  expect(JSON.parse(readFileSync(style, "utf8")).style).toBe("ultra-simple");
  expect(existsSync(join(common, "simple-changes/policy-trust.json"))).toBe(
    true
  );
  expect(run([...args, "--confirm"]).code).not.toBe(0);
});
test("personal setup distinguishes Git failure from a known non-repository and respects repository settings", () => {
  const { base, config, root, path, run } = fixture();
  const args = ["setup", "--quick-start", "--scope", "personal", "--confirm"];
  expect(setupHasRepository(base)).toBe(false);
  expect(setupHasRepository(root)).toBe(true);
  writePolicyFile(path, { ...DEFAULT_POLICY, gitPushAuthorization: "never" });
  expect(run(args).code).not.toBe(0);
  const personal = join(config, "simple-changes/preferences.json");
  expect(existsSync(personal)).toBe(false);
  writeFixture(base, "broken/.git", "gitdir: missing");
  expect(run(args, join(base, "broken")).code).not.toBe(0);
  expect(existsSync(personal)).toBe(false);
  expect(run(args, base).code).toBe(0);
  expect(existsSync(personal)).toBe(true);
});
test("late failure restores changed blocks and removes every new file, including the receipt", () => {
  const { root, path, style, common } = fixture();
  const instructions = join(root, "AGENTS.md");
  const receipt = join(common, "simple-changes/policy-trust.json");
  const files = [style, path, receipt, instructions];
  const target = { path: instructions, scope: "repository" as const };
  writeFileSync(instructions, "existing instructions\n");
  expect(() =>
    withSetupTransaction(files, () => {
      writeInstructionPointer(target, "confirm-ready");
      writeScratchFileRule(target);
      writePolicyFile(path, DEFAULT_POLICY);
      writeRepositoryPolicyTrustReceipt(root, common, "owner", "test");
      writeCommunication(style, "ultra-simple", false);
      throw new Error("late failure");
    })
  ).toThrow("late failure");
  expect(readFileSync(instructions, "utf8")).toBe("existing instructions\n");
  for (const file of [style, path, receipt]) {
    expect(existsSync(file)).toBe(false);
  }
});
test("a concurrent first save wins and personal writers share a lock", () => {
  const { path, style } = fixture();
  expect(() =>
    withSetupTransaction(
      [style, path],
      () => {
        writeCommunication(style, "ultra-simple", false);
        writeFileSync(path, "competitor");
        writePolicyFile(path, DEFAULT_POLICY);
      },
      true
    )
  ).toThrow("changed");
  expect(readFileSync(path, "utf8")).toBe("competitor");
  expect(existsSync(style)).toBe(false);
  expect(() =>
    withPersonalSetupLock(path, () => withPersonalSetupLock(path, () => true))
  ).toThrow("lock");
  expect(withPersonalSetupLock(path, () => true)).toBe(true);
});
test("FSD requires a compatible provider, explicit activation, and reverses without rewriting settings", () => {
  const { run, root, path, style } = fixture();
  const args = ["setup", "--full-self-drive"];
  expect(run([...args, "--confirm"]).message).toContain(
    "Install Simple Changelogs"
  );
  expect(existsSync(path)).toBe(false);
  const provider = install(root);
  const policy = {
    ...DEFAULT_POLICY,
    gitPushAuthorization: "never" as const,
    productionDeploy: "deny" as const,
  };
  writePolicyFile(path, policy);
  writeCommunication(style, "standard", false);
  expect(run(args).data.written).toBe(false);
  const inspect = () => run(["initialize", "--mode", "queue"]).data;
  expect(inspect().fullSelfDrive).toBeUndefined();
  expect(run([...args, "--confirm"]).code).toBe(0);
  expect(inspect()).toMatchObject({
    communication: { style: "ultra-simple" },
    fullSelfDrive: { status: "enabled" },
    gitPushAuthorization: "never",
    productionDeploy: "deny",
  });
  rmSync(join(provider, "scripts/handoff.ts"));
  expect(inspect()).toMatchObject({
    communication: { style: "standard" },
    fullSelfDrive: { status: "unavailable" },
  });
  expect(run([...args, "--disable", "--confirm"]).code).toBe(0);
  expect(inspect().fullSelfDrive).toBeUndefined();
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(policy);
});
test("FSD automates permitted handoff but does not grant authority", () => {
  expect(presetPolicy(DEFAULT_POLICY)).toEqual(DEFAULT_POLICY);
  const allowed = {
    ...DEFAULT_POLICY,
    defaultFinish: "ship" as const,
    productionDeploy: "allow" as const,
  };
  expect(presetPolicy(allowed)).toEqual({
    ...allowed,
    handoffTiming: "automatic",
  });
  expect(
    presetPolicy({ ...allowed, handoffTiming: "user-signaled" }).handoffTiming
  ).toBe("user-signaled");
  expect(
    presetPolicy({ ...allowed, productionDeploy: "ask" }).productionDeploy
  ).toBe("ask");
});
test("preset-only flags never start initialize or mix with unrelated setup", () => {
  const { run, path } = fixture();
  for (const flag of ["--quick-start", "--full-self-drive", "--disable"]) {
    expect(run(["initialize", "--mode", "ship", flag, "--confirm"]).code).toBe(
      2
    );
    expect(run(["setup", "--finish", "ship", flag, "--confirm"]).code).toBe(2);
  }
  expect(existsSync(path)).toBe(false);
});
test("no animated host on CI, pipes, older Bun, limited terminals or reduced motion", () => {
  const terminal = {
    ci: false,
    columns: 80,
    interactive: true,
    motion: true,
    term: "xterm",
    version: "1.3.14",
  };
  expect(animatedTerminal(terminal)).toBe(true);
  for (const limit of [
    { ci: true },
    { interactive: false },
    { motion: false },
    { columns: 30 },
    { term: "dumb" },
    { version: "1.3.13" },
  ]) {
    expect(animatedTerminal({ ...terminal, ...limit })).toBe(false);
  }
});
