import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { WorktreeClaim } from "./types.ts";

const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", args, { cwd, encoding: "utf8", timeout: 3000 });
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const CLAIM_ID = /^claim-[a-f0-9-]+$/;
const hookPath = (claim: WorktreeClaim) => {
  if (process.platform === "win32" || !CLAIM_ID.test(claim.claimId)) {
    return;
  }
  const dir = git(claim.path, "rev-parse", "--absolute-git-dir");
  if (dir.status !== 0) {
    return;
  }
  const common = realpathSync(claim.commonGitDirectory);
  const metadata = realpathSync(dir.stdout.trim());
  if (
    metadata === common ||
    !metadata.startsWith(`${join(common, "worktrees")}/`)
  ) {
    return;
  }
  return join(metadata, `simple-changes-hook-${claim.claimId}`);
};
const HOOKS = ["post-commit", "post-merge"] as const;
const script = (claim: WorktreeClaim, hook: (typeof HOOKS)[number]) =>
  "#!/bin/sh\n" +
  [
    process.execPath,
    fileURLToPath(new URL("./claim-post-commit.ts", import.meta.url)),
    claim.path,
    claim.claimId,
    claim.owner.agentId,
  ]
    .map(quote)
    .join(" ") +
  (hook === "post-merge" ? ' merge "$1"' : " commit") +
  " >/dev/null 2>&1 || :\n";

// Never enable extensions.worktreeConfig implicitly or replace existing
// hooks. If an existing configuration cannot be preserved, manual attestation
// remains required and the ordinary coverage gate still applies.
export function installClaimCommitHook(claim: WorktreeClaim) {
  if (process.env.SIMPLE_CHANGES_CLAIM_COMMIT_HOOK === "0") {
    return false;
  }
  try {
    const path = hookPath(claim);
    if (!path) {
      return false;
    }
    const extension = git(
      claim.path,
      "config",
      "--local",
      "--bool",
      "--get",
      "extensions.worktreeConfig"
    );
    if (extension.status !== 0 || extension.stdout.trim() !== "true") {
      return false;
    }
    if (git(claim.path, "config", "--get-all", "core.hooksPath").status !== 1) {
      return false;
    }
    if (
      readdirSync(join(claim.commonGitDirectory, "hooks")).some(
        (file) => !file.endsWith(".sample")
      )
    ) {
      return false;
    }
    mkdirSync(path, { mode: 0o700 });
    for (const hook of HOOKS) {
      writeFileSync(join(path, hook), script(claim, hook), {
        flag: "wx",
        mode: 0o700,
      });
    }
    return (
      git(claim.path, "config", "--worktree", "core.hooksPath", path).status ===
      0
    );
  } catch {
    return false;
  }
}

export function removeClaimCommitHook(claim: WorktreeClaim) {
  try {
    const path = hookPath(claim);
    if (!path) {
      return;
    }
    const config = git(
      claim.path,
      "config",
      "--worktree",
      "--get-all",
      "core.hooksPath"
    );
    if (
      config.status === 0 &&
      config.stdout.trim() === path &&
      HOOKS.every(
        (hook) => readFileSync(join(path, hook), "utf8") === script(claim, hook)
      ) &&
      git(claim.path, "config", "--worktree", "--unset", "core.hooksPath")
        .status === 0
    ) {
      for (const hook of HOOKS) {
        unlinkSync(join(path, hook));
      }
    }
  } catch {
    // A human edit or missing checkout is never a reason to replace a hook.
  }
}
