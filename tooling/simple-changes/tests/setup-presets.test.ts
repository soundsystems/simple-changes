import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
import { withPersonalSetupLock } from "../../../skills/simple-changes/scripts/lib/setup-recovery.ts";
import { animatedTerminal } from "../../../skills/simple-changes/scripts/lib/setup-splash.ts";
import {
  setupHasRepository,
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

const interruptSetup = (path: string, destination?: string) => {
  const source = join(
    import.meta.dir,
    "../../../skills/simple-changes/scripts/lib/setup-transaction.ts"
  );
  const result = spawnSync(
    [
      process.execPath,
      "-e",
      `
 import {withPersonalSetupLock} from ${JSON.stringify(join(source, "..", "setup-recovery.ts"))};
 import {withSetupTransaction,installSetupFile} from ${JSON.stringify(source)};
 const target=${JSON.stringify(destination)};
 withPersonalSetupLock(${JSON.stringify(path)},()=>{
   if(!target) process.exit(17);
   withSetupTransaction([target,target+".second"],()=>{
     require('node:fs').writeFileSync(target+".stage","interrupted");
     installSetupFile(target+".stage",target);
     process.exit(17);
   });
 });`,
    ],
    { stderr: "pipe" }
  );
  expect(result.exitCode).toBe(17);
};
test("interrupted setup keeps a private preimage without reverting later edits", () => {
  const { config, path, run } = fixture();
  const personal = join(config, "simple-changes/preferences.json");
  writeFileSync(path, "settings-fixture-nonpublic-before");
  interruptSetup(personal, path);
  expect(readFileSync(path, "utf8")).toBe("interrupted");
  writeFileSync(path, "later user edit");
  const preview = run(["setup-recovery"]);
  expect(preview.code).toBe(0);
  expect(preview.data.archived).toBe(false);
  expect(JSON.stringify(preview)).not.toContain(
    "settings-fixture-nonpublic-before"
  );
  const approval = ["setup-recovery", "--attempt-id", preview.data.attemptId];
  expect(run(approval).code).not.toBe(0);
  expect(run(["setup-recovery", "--confirm"]).code).not.toBe(0);
  expect(run([...approval, "--confirm", "--dry-run"]).code).not.toBe(0);
  expect(
    run([...approval.slice(0, 2), crypto.randomUUID(), "--confirm"]).code
  ).not.toBe(0);
  const recovered = run([...approval, "--confirm"]);
  expect(recovered.code).toBe(0);
  expect(recovered.data.archived).toBe(true);
  const dir = recovered.data.path;
  const files = JSON.parse(readFileSync(join(dir, "originals.json"), "utf8"));
  expect(files[0].path).toBe(path);
  expect(readFileSync(join(dir, files[0].backup), "utf8")).toBe(
    "settings-fixture-nonpublic-before"
  );
  expect(files[1]).toEqual({ backup: null, path: `${path}.second` });
  expect(readFileSync(path, "utf8")).toBe("later user edit");
  expect(withPersonalSetupLock(personal, () => true)).toBe(true);
  interruptSetup(personal);
  expect(run([...approval, "--confirm"]).code).not.toBe(0);
  const next = run(["setup-recovery"]);
  expect(next.data.attemptId).not.toBe(preview.data.attemptId);
  expect(
    run(["setup-recovery", "--confirm", "--attempt-id", next.data.attemptId])
      .code
  ).toBe(0);
});

test("live, foreign, and ambiguous setup locks are never displaced", () => {
  const { config, run } = fixture();
  const personal = join(config, "simple-changes/preferences.json");
  withPersonalSetupLock(personal, () => {
    const owner = join(config, "simple-changes/setup.lock/owner.json");
    const details = JSON.parse(readFileSync(owner, "utf8"));
    const args = ["setup-recovery", "--attempt-id", details.id, "--confirm"];
    for (const contents of [
      JSON.stringify(details),
      JSON.stringify({ ...details, hostname: "other", pid: 2_147_483_647 }),
      "{",
    ]) {
      writeFileSync(owner, contents);
      expect(run(["setup-recovery"]).code).not.toBe(0);
      expect(run(args).code).not.toBe(0);
      expect(readFileSync(owner, "utf8")).toBe(contents);
    }
  });
  const legacy = join(config, "simple-changes/setup.lock");
  writeFileSync(legacy, "123");
  expect(run(["setup-recovery"]).code).not.toBe(0);
  expect(readFileSync(legacy, "utf8")).toBe("123");
});
test("failed rollback keeps both a newer edit and the original private bytes", () => {
  const { config, path } = fixture();
  const personal = join(config, "simple-changes/preferences.json");
  writeFileSync(path, "first");
  expect(() =>
    withPersonalSetupLock(personal, () =>
      withSetupTransaction([path], () => {
        writePolicyFile(path, DEFAULT_POLICY);
        writeFileSync(path, "someone else");
        throw new Error("stop");
      })
    )
  ).toThrow("rollback");
  const directory = join(config, "simple-changes");
  const archives = readdirSync(directory).filter((item) =>
    item.startsWith("setup.recovered-")
  );
  expect(archives).toHaveLength(1);
  expect(
    readFileSync(join(directory, archives[0] ?? "", "before-0"), "utf8")
  ).toBe("first");
  expect(readFileSync(path, "utf8")).toBe("someone else");
  expect(existsSync(join(directory, "setup.lock"))).toBe(false);
});

test.each(["once", "persistent", "copy"])(
  "setup journals the installation before its first readback (%s)",
  (scenario) => {
    const { config, path } = fixture();
    const personal = join(config, "simple-changes/preferences.json");
    const lib = resolve(
      import.meta.dir,
      "../../../skills/simple-changes/scripts/lib"
    );
    const original = scenario === "copy" ? null : "original";
    if (original) {
      writeFileSync(path, original);
    }
    // Isolate the one-shot I/O failure so it cannot affect other writers.
    const result = spawnSync(
      [
        process.execPath,
        "-e",
        `
const fs = require("node:fs");
const file = ${JSON.stringify(path)};
const stage = file + ".stage";
const scenario = ${JSON.stringify(scenario)};
fs.writeFileSync(stage, "installed");
let hits = 0;
const stat = fs.lstatSync;
fs.lstatSync = (p, ...args) => {
  if (p === file && !fs.existsSync(stage) && (hits === 0 || scenario === "persistent")) {
    hits++;
    throw Object.assign(new Error("readback failed"), { code: "EIO" });
  }
  return stat(p, ...args);
};
if (scenario === "copy") fs.linkSync = () => { throw new Error("no links"); };
const { withPersonalSetupLock } = await import(${JSON.stringify(join(lib, "setup-recovery.ts"))});
const { withSetupTransaction, installSetupFile } = await import(${JSON.stringify(join(lib, "setup-transaction.ts"))});
try {
  withPersonalSetupLock(${JSON.stringify(personal)}, () =>
    withSetupTransaction([file], () => installSetupFile(stage, file)));
} catch (e) {
  console.log(JSON.stringify({hits, retained: e instanceof AggregateError}));
}
`,
      ],
      { stderr: "pipe", stdout: "pipe" }
    );
    expect(result.exitCode).toBe(0);
    const failure = JSON.parse(result.stdout.toString());
    expect(failure.hits).toBeGreaterThan(0);
    const directory = join(config, "simple-changes");
    expect(existsSync(join(directory, "setup.lock"))).toBe(false);
    const archives = readdirSync(directory).filter((item) =>
      item.startsWith("setup.recovered-")
    );
    if (scenario === "once") {
      expect(readFileSync(path, "utf8")).toBe("original");
      expect(archives).toHaveLength(0);
    } else {
      expect(failure.retained).toBe(true);
      expect(archives).toHaveLength(1);
      const archive = join(directory, archives[0] ?? "");
      expect(existsSync(join(archive, "originals.json"))).toBe(true);
      if (original) {
        expect(readFileSync(join(archive, "before-0"), "utf8")).toBe(original);
      }
      expect(readFileSync(path, "utf8")).toBe("installed");
    }
  }
);
