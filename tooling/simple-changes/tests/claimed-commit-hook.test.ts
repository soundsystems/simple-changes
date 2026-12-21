import { expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "bun";
import { createTestRepository } from "./helpers.ts";

const cli = fileURLToPath(
  new URL(
    "../../../skills/simple-changes/scripts/simple-changes.ts",
    import.meta.url
  )
);

test.skipIf(process.platform === "win32")(
  "plain commits only attach the matching claim session and keep other Git hooks",
  () => {
    const fixture = createTestRepository();
    const cwd = fixture.root;
    const worktree = join(cwd, "..", "hook-author");
    const session = "fixture-hook-author";
    function run(cmd: string[], path = cwd, thread = "") {
      const result = spawnSync(cmd, {
        cwd: path,
        env: {
          ...process.env,
          CLAUDE_CODE_SESSION_ID: "",
          CODEX_THREAD_ID: thread,
          SIMPLE_CHANGES_CLAIM_COMMIT_HOOK: "",
        },
      });
      return {
        code: result.exitCode,
        err: result.stderr.toString(),
        out: result.stdout.toString(),
      };
    }
    function git(path: string, ...args: string[]) {
      const result = run(["git", ...args], path);
      expect(result.err).not.toContain("fatal:");
      expect(result.code).toBe(0);
      return result.out.trim();
    }
    function call(path: string, thread: string, ...args: string[]) {
      return run([process.execPath, cli, ...args, "--json"], path, thread);
    }
    try {
      const base = "refs/heads/main";
      git(cwd, "config", "extensions.worktreeConfig", "true");
      git(cwd, "worktree", "add", "-b", "hook-author", worktree);
      const claimed = call(
        cwd,
        session,
        "worktree",
        "claim",
        "--agent-id",
        "fixture",
        "--adapter",
        "codex",
        "--worktree",
        worktree
      );
      expect(claimed.code).toBe(0);
      const data = JSON.parse(claimed.out);
      expect(data.commitHookInstalled).toBe(true);
      expect(run(["git", "config", "--get", "core.hooksPath"]).code).toBe(1);
      expect(
        run(
          ["git", "commit", "--allow-empty", "-m", "author"],
          worktree,
          session
        ).code
      ).toBe(0);
      const preflight = () =>
        call(
          worktree,
          "",
          "proposal",
          "preflight-publish",
          "--base",
          base,
          "--head",
          git(worktree, "rev-parse", "HEAD")
        );
      expect(preflight().code).toBe(0);
      writeFileSync(join(cwd, "from-main.txt"), "separate upstream file");
      git(cwd, "add", "from-main.txt");
      git(cwd, "commit", "-m", "upstream");
      expect(
        run(["git", "merge", "--no-ff", "--no-edit", "main"], worktree, session)
          .code
      ).toBe(0);
      expect(
        git(worktree, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")
      ).toHaveLength(3);
      expect(preflight().code).toBe(0);
      expect(
        run(["git", "commit", "--allow-empty", "-m", "human"], worktree).code
      ).toBe(0);
      expect(
        run(
          ["git", "commit", "--allow-empty", "-m", "foreign"],
          worktree,
          "wrong-session"
        ).code
      ).toBe(0);
      expect(
        run(
          ["git", "commit", "--allow-empty", "--amend", "-m", "amended"],
          worktree,
          session
        ).code
      ).toBe(0);
      const refused = preflight();
      expect(refused.code).toBe(3);
      expect(JSON.parse(refused.out).unattributed).toHaveLength(2);
      writeFileSync(join(worktree, "README.md"), "feature version");
      git(worktree, "add", "README.md");
      expect(
        run(["git", "commit", "-m", "feature edit"], worktree, session).code
      ).toBe(0);
      writeFileSync(join(cwd, "README.md"), "different upstream version");
      git(cwd, "add", "README.md");
      git(cwd, "commit", "-m", "conflicting upstream edit");
      expect(
        run(["git", "merge", "--no-ff", "main"], worktree, session).code
      ).toBe(1);
      writeFileSync(join(worktree, "README.md"), "manual conflict resolution");
      git(worktree, "add", "README.md");
      expect(run(["git", "commit", "--no-edit"], worktree, session).code).toBe(
        0
      );
      const conflict = preflight();
      expect(conflict.code).toBe(3);
      expect(JSON.parse(conflict.out).unattributed).toContain(
        git(worktree, "rev-parse", "HEAD")
      );
      expect(
        call(
          cwd,
          session,
          "worktree",
          "release",
          "--agent-id",
          "fixture",
          "--claim-id",
          data.claim.claimId
        ).code
      ).toBe(0);
      expect(
        run(["git", "config", "--get", "core.hooksPath"], worktree).code
      ).toBe(1);
      const existing = join(cwd, ".git", "hooks", "post-commit");
      writeFileSync(existing, "#!/bin/sh\nexit 0\n");
      chmodSync(existing, 0o700);
      const preserved = call(
        cwd,
        session,
        "worktree",
        "claim",
        "--agent-id",
        "fixture",
        "--adapter",
        "codex",
        "--worktree",
        worktree
      );
      expect(preserved.code).toBe(0);
      expect(JSON.parse(preserved.out).commitHookInstalled).toBe(false);
      expect(
        run(["git", "config", "--get", "core.hooksPath"], worktree).code
      ).toBe(1);
    } finally {
      run(["git", "worktree", "remove", worktree]);
      fixture.cleanup();
    }
  },
  30_000
);
