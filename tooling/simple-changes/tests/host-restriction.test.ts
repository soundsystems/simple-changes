import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "bun";
import { createTestRepository, git } from "./helpers.ts";

const cli = join(
  import.meta.dir,
  "../../../skills/simple-changes/scripts/simple-changes.ts"
);
for (const mode of [
  "read-only",
  "noninteractive",
  "native-only-relay",
  "approved",
]) {
  test(`host restriction ${mode} cannot authorize a claim or preparation`, () => {
    const fixture = createTestRepository();
    try {
      const target = join(fixture.base, "target");
      git(fixture.root, ["worktree", "add", target]);
      const list = () => git(fixture.root, ["worktree", "list", "--porcelain"]);
      const before = list();
      const invoke = (args: string[]) =>
        spawnSync([process.execPath, cli, ...args], {
          cwd: fixture.root,
          env: { ...process.env, SIMPLE_CHANGES_HOST_RESTRICTION: mode },
          stderr: "pipe",
          stdin: "ignore",
          stdout: "pipe",
        });
      expect(invoke(["--version"]).exitCode).toBe(0);
      for (const args of [
        ["worktree", "claim", "--worktree", target, "--adapter", "manual"],
        [
          "worktree",
          "prepare",
          "--worktree",
          join(fixture.base, "new"),
          "--branch",
          "new",
          "--head",
          git(fixture.root, ["rev-parse", "HEAD"]),
          "--adapter",
          "codex",
        ],
        ["worktree", "observe"],
        ["loop", "turn-check"],
        ["prepare-agent", "--run-id", "run-demo", "--purpose", "demo"],
        ["loop", "start", "--mode", "ship"],
      ]) {
        const result = invoke([...args, "--agent-id", "fixture", "--json"]);
        expect(result.exitCode).not.toBe(0);
        expect(JSON.parse(new TextDecoder().decode(result.stderr)).guard).toBe(
          "host-restriction"
        );
        if (mode === "native-only-relay" || mode === "noninteractive") {
          const refusal = JSON.parse(new TextDecoder().decode(result.stderr));
          expect(refusal).toMatchObject({
            approvalVerification: "unavailable",
            ok: false,
            requestSent: false,
          });
          expect(refusal.error).toContain("Consent is unknown");
        }
        expect(list()).toBe(before);
        expect(existsSync(join(fixture.root, ".git", "simple-changes"))).toBe(
          false
        );
      }
    } finally {
      fixture.cleanup();
    }
  }, 30_000);
}
test("Grok declarations alone never write an attestation or install a stop hook", () => {
  const fixture = createTestRepository();
  try {
    for (const name of ["grok", "grok-build", "grok-bot"]) {
      for (const command of [
        ["author", "attest"],
        ["author", "commit"],
        ["harness", "stop-hook"],
      ]) {
        const result = spawnSync(
          [process.execPath, cli, ...command, "--harness", name, "--json"],
          {
            cwd: fixture.root,
            env: { ...process.env, GROK_SESSION_ID: "declared-only" },
            stderr: "pipe",
            stdout: "pipe",
          }
        );
        expect(result.exitCode).not.toBe(0);
        expect(new TextDecoder().decode(result.stderr)).toContain(
          command[0] === "harness" ? "claude-code or codex" : "Grok"
        );
        expect(
          existsSync(
            join(fixture.root, ".git", "simple-changes", "review-ledger.json")
          )
        ).toBe(false);
      }
    }
  } finally {
    fixture.cleanup();
  }
}, 30_000);

import { rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { checkWindowsWorkDirectory } from "../../../skills/simple-changes/scripts/lib/windows-workdir-guard.ts";

test.skipIf(process.platform !== "win32")(
  "unsafe binding namespace prevents a lease in a private Windows checkout",
  () => {
    const path = join(homedir(), `sc-bind-${crypto.randomUUID()}-qa`);
    checkWindowsWorkDirectory("create", path);
    try {
      git(path, ["init", "-b", "main"]);
      git(path, [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "base",
      ]);
      const state = join(path, ".git", "simple-changes");
      checkWindowsWorkDirectory("create", state);
      writeFileSync(join(state, "windows-work-directories"), "preserve");
      const args = [
        process.execPath,
        cli,
        "loop",
        "start",
        "--mode",
        "queue",
        "--agent-id",
        "test",
        "--json",
      ];
      const result = spawnSync(args, { cwd: path, stderr: "pipe" });
      expect(result.exitCode).toBe(5);
      expect(new TextDecoder().decode(result.stderr)).toContain(
        "private bindings"
      );
      const status = spawnSync(
        [process.execPath, cli, "loop", "status", "--json"],
        { cwd: path, stdout: "pipe" }
      );
      expect(
        JSON.parse(new TextDecoder().decode(status.stdout)).lease
      ).toBeNull();
    } finally {
      rmSync(path, { maxRetries: 3, recursive: true });
    }
  },
  30_000
);
