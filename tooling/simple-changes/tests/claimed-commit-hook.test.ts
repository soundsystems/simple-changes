import { expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "bun";
import {
  installClaimCommitHook,
  removeClaimCommitHook,
} from "../../../skills/simple-changes/scripts/lib/claimed-commit-hook.ts";
import {
  applyReplayRecord,
  readReviewLedger,
} from "../../../skills/simple-changes/scripts/lib/review-ledger.ts";
import type { WorktreeClaim } from "../../../skills/simple-changes/scripts/lib/types.ts";
import {
  claimWorktree,
  releaseHandoffWorktreeClaim,
  takeoverWorktreeClaim,
} from "../../../skills/simple-changes/scripts/lib/worktree-coordination.ts";
import { runWithFakeGit } from "./fake-git.ts";
import { createTestRepository, git as fixtureGit } from "./helpers.ts";

const cli = fileURLToPath(
  new URL(
    "../../../skills/simple-changes/scripts/simple-changes.ts",
    import.meta.url
  )
);

function hookWithConfigFailure(
  copy: string,
  claim: WorktreeClaim,
  operation: "installClaimCommitHook" | "removeClaimCommitHook",
  failure: string | { flag: string; mode: "bytes:3" }
) {
  const cleanup: (() => void)[] = [];
  try {
    return runWithFakeGit(
      {
        body: `import { ${operation} } from ${JSON.stringify(copy)};
        let warning = "";
        process.stderr.write = text => { warning += text; return true; };
        console.log(JSON.stringify({ outcome: ${operation}(${JSON.stringify(claim)}), warning }));`,
        ...(typeof failure === "string"
          ? { failFlag: failure, flag: "", lost: 0 }
          : { ...failure, lost: 1 }),
      },
      (dispose) => cleanup.push(dispose)
    ).reply;
  } finally {
    for (const dispose of cleanup) {
      dispose();
    }
  }
}

test.skipIf(process.platform === "win32")(
  "cross-installation cleanup verifies the original script and owner without running it",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "hook-installation-"));
    const path = join(root, "linked");
    try {
      fixtureGit(root, ["init", "-b", "main"]);
      fixtureGit(root, ["config", "extensions.worktreeConfig", "true"]);
      fixtureGit(root, ["worktree", "add", "--orphan", "-b", "linked", path]);
      const claim: WorktreeClaim = {
        branch: "linked",
        changeDigest: "fixture",
        claimId: "claim-abc",
        commonGitDirectory: join(root, ".git"),
        createdAt: "",
        headSha: null,
        owner: { adapter: "fixture", agentId: "owner", ownerRef: null },
        path,
        repositoryId: "fixture",
        schemaVersion: 1,
        state: "active",
        updatedAt: "",
      };
      const copy = join(root, "claimed-commit-hook.ts");
      copyFileSync(join(dirname(cli), "lib", "claimed-commit-hook.ts"), copy);
      symlinkSync(
        join(dirname(cli), "lib", "git-location.ts"),
        join(root, "git-location.ts")
      );
      const helper = join(root, "claim-post-commit.ts");
      const current = join(dirname(cli), "lib", "claim-post-commit.ts");
      copyFileSync(current, helper);
      const other = await import(copy);
      expect(other.installClaimCommitHook(claim)).toBe(true);
      const configured = () =>
        fixtureGit(path, ["config", "--worktree", "--get", "core.hooksPath"]);
      const hooks = configured();
      const file = join(hooks, "post-merge");
      const original = readFileSync(file, "utf8");
      expect(original).toContain(helper);
      expect(
        hookWithConfigFailure(copy, claim, "removeClaimCommitHook", {
          flag: "rev-parse --absolute-git-dir",
          mode: "bytes:3",
        })
      ).toEqual({
        outcome: "retained",
        warning: expect.stringContaining(path),
      });
      expect(configured()).toBe(hooks);
      expect(installClaimCommitHook(claim)).toBe(true);
      renameSync(helper, join(root, "saved-helper.ts"));
      expect(installClaimCommitHook(claim)).toBe(false);
      writeFileSync(helper, "// Older helper without the opt-out contract");
      expect(installClaimCommitHook(claim)).toBe(false);
      copyFileSync(current, helper);
      expect(
        removeClaimCommitHook({
          ...claim,
          owner: { ...claim.owner, agentId: "different" },
        })
      ).toBe("retained");
      expect(configured()).toBe(hooks);
      writeFileSync(
        file,
        original.replace("claim-post-commit.ts", "edited.ts")
      );
      expect(installClaimCommitHook(claim)).toBe(false);
      expect(removeClaimCommitHook(claim)).toBe("retained");
      expect(configured()).toBe(hooks);
      writeFileSync(file, original);
      const metadata = join(hooks, "installation.json");
      const record = readFileSync(metadata);
      writeFileSync(metadata, "[]");
      expect(installClaimCommitHook(claim)).toBe(false);
      expect(removeClaimCommitHook(claim)).toBe("retained");
      expect(configured()).toBe(hooks);
      writeFileSync(metadata, record);
      writeFileSync(helper, "// Stale helper does not prevent exact cleanup");
      expect(
        hookWithConfigFailure(
          copy,
          claim,
          "removeClaimCommitHook",
          "config --worktree --fixed-value --unset"
        )
      ).toEqual({
        outcome: "retained",
        warning: expect.stringContaining(hooks),
      });
      expect(configured()).toBe(hooks);
      expect(readFileSync(file, "utf8")).toBe(original);
      const moved = join(root, "saved-hooks");
      renameSync(hooks, moved);
      expect(removeClaimCommitHook(claim)).toBe("retained");
      expect(configured()).toBe(hooks);
      renameSync(moved, hooks);
      expect(removeClaimCommitHook(claim)).toBe("removed");
      expect(existsSync(hooks)).toBe(false);
      expect(removeClaimCommitHook(claim)).toBe("absent");
      expect(
        spawnSync([
          "git",
          "-C",
          path,
          "config",
          "--worktree",
          "--get",
          "core.hooksPath",
        ]).exitCode
      ).toBe(1);
      // An interrupted install left only the exact installation record.
      mkdirSync(hooks, { mode: 0o700 });
      writeFileSync(metadata, JSON.stringify([process.execPath, current]));
      writeFileSync(file, "user hook");
      expect(installClaimCommitHook(claim)).toBe(false);
      expect(readFileSync(file, "utf8")).toBe("user hook");
      renameSync(file, join(root, "saved-user-hook"));
      expect(installClaimCommitHook(claim)).toBe(true);
      chmodSync(file, 0o600);
      expect(installClaimCommitHook(claim)).toBe(false);
      chmodSync(file, 0o700);
      expect(installClaimCommitHook(claim)).toBe(true);
      const saved = join(root, "saved-installation.json");
      renameSync(metadata, saved);
      expect(removeClaimCommitHook(claim)).toBe("retained");
      expect(configured()).toBe(hooks);
      renameSync(saved, metadata);
      expect(removeClaimCommitHook(claim)).toBe("removed");
      expect(existsSync(hooks)).toBe(false);
      expect(
        hookWithConfigFailure(
          copy,
          claim,
          "installClaimCommitHook",
          "config --worktree"
        )
      ).toEqual({
        outcome: false,
        warning: expect.stringContaining(hooks),
      });
      expect(readFileSync(file, "utf8")).toBe(original);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  }
);

test.skipIf(process.platform === "win32")(
  "only proven merges attach the matching claim session and preserve other hooks",
  () => {
    const fixture = createTestRepository();
    const cwd = fixture.root;
    const worktree = join(cwd, "..", "hook-author");
    const session = "fixture-hook-author";
    function run(cmd: string[], path = cwd, thread = "", hook = "") {
      const result = spawnSync(cmd, {
        cwd: path,
        env: {
          ...process.env,
          CLAUDE_CODE_SESSION_ID: "",
          CODEX_THREAD_ID: thread,
          SIMPLE_CHANGES_CLAIM_COMMIT_HOOK: hook,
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
      const claim = () =>
        call(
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
      const claimed = claim();
      expect(claimed.code).toBe(0);
      const data = JSON.parse(claimed.out);
      expect(data.commitHookInstalled).toBe(true);
      expect(JSON.parse(claim().out).commitHookInstalled).toBe(true);
      const hooks = git(
        worktree,
        "config",
        "--worktree",
        "--get",
        "core.hooksPath"
      );
      expect(existsSync(join(hooks, "post-commit"))).toBe(false);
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
      const plain = git(worktree, "rev-parse", "HEAD");
      expect(preflight().code).toBe(3);
      expect(JSON.parse(preflight().out).unattributed).toEqual([plain]);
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
      expect(JSON.parse(preflight().out).unattributed).toEqual([plain]);
      git(cwd, "commit", "--allow-empty", "-m", "second upstream");
      expect(
        run(
          ["git", "merge", "--no-ff", "--no-edit", "main"],
          worktree,
          session,
          "0"
        ).code
      ).toBe(0);
      const optedOut = git(worktree, "rev-parse", "HEAD");
      expect(JSON.parse(preflight().out).unattributed).toContain(optedOut);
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
      expect(JSON.parse(refused.out).unattributed).toHaveLength(4);
      for (const mode of ["squash", "no-commit"]) {
        writeFileSync(join(cwd, mode), mode);
        git(cwd, "add", mode);
        git(cwd, "commit", "-m", mode);
        const replay =
          mode === "squash"
            ? ["merge", "--squash"]
            : ["cherry-pick", "--no-commit"];
        expect(run(["git", ...replay, "main"], worktree, session).code).toBe(0);
        expect(
          run(["git", "commit", "-m", "ordinary message"], worktree, session)
            .code
        ).toBe(0);
        const destination = git(worktree, "rev-parse", "HEAD");
        const legacy = join(dirname(cli), "lib", "claim-post-commit.ts");
        expect(
          run(
            [
              process.execPath,
              legacy,
              worktree,
              data.claim.claimId,
              "fixture",
              "commit",
            ],
            worktree,
            session
          ).code
        ).toBe(0);
        const report = call(
          worktree,
          "",
          "author",
          "coverage",
          "--base",
          "HEAD^",
          "--head",
          destination
        );
        expect(JSON.parse(report.out).unattributed).toEqual([destination]);
        // Even if replay lineage is added later, the hook must not have
        // supplied an implementation credit that would hide an edit gap.
        const { ledger } = readReviewLedger(data.claim.commonGitDirectory);
        const source = git(cwd, "rev-parse", "main");
        const replayed = applyReplayRecord(
          ledger,
          destination,
          {
            detail: "fixture replay",
            orderedSources: [source],
            verification: "inconclusive",
          },
          "2026-01-01T00:00:00.000Z"
        );
        expect(replayed.ownGaps).toEqual({
          uncoveredEdit: true,
          unresolvedSources: [source],
        });
      }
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
      const conflict = call(
        worktree,
        "",
        "author",
        "coverage",
        "--base",
        base,
        "--head",
        "HEAD"
      );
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
      expect(existsSync(hooks)).toBe(false);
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
      fixture.cleanup();
    }
  },
  30_000
);

test.skipIf(process.platform === "win32")(
  "handoff and either takeover remove only the previous owner's exact hook",
  () => {
    const fixture = createTestRepository();
    const { root, base } = fixture;
    try {
      const path = join(base, "linked");
      fixtureGit(root, ["config", "extensions.worktreeConfig", "true"]);
      fixtureGit(root, ["worktree", "add", "-b", "linked", path]);
      const install = (owner: string) => {
        const claim = claimWorktree(root, owner, path, "fixture");
        expect(installClaimCommitHook(claim)).toBe(true);
        return {
          claim,
          hooks: fixtureGit(path, ["config", "--get", "core.hooksPath"]),
        };
      };
      const first = install("first");
      releaseHandoffWorktreeClaim(path, "first");
      expect(existsSync(first.hooks)).toBe(false);
      const { claim, hooks } = install("second");
      for (const action of ["reassign", "release"] as const) {
        const result = takeoverWorktreeClaim({
          action,
          approvedBy: "fixture",
          claimId: claim.claimId,
          expectedBranch: claim.branch,
          expectedHeadSha: claim.headSha,
          expectedStatusDigest: claim.changeDigest,
          newAgentId: action,
          reason: "Fixture takeover",
          repositoryPath: root,
        });
        expect(existsSync(hooks)).toBe(false);
        if (action === "reassign") {
          expect(installClaimCommitHook(result.claim)).toBe(true);
        }
      }
      const last = install("last");
      const file = join(last.hooks, "post-merge");
      writeFileSync(file, "# user modification");
      releaseHandoffWorktreeClaim(path, "last");
      expect(fixtureGit(path, ["config", "--get", "core.hooksPath"])).toBe(
        last.hooks
      );
      expect(readFileSync(file, "utf8")).toBe("# user modification");
    } finally {
      fixture.cleanup();
    }
  }
);
