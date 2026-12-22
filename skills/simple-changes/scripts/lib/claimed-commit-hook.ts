import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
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
const INSTALLATION = "installation.json";
const installation = [
  process.execPath,
  fileURLToPath(new URL("./claim-post-commit.ts", import.meta.url)),
] as const;
const script = (
  claim: WorktreeClaim,
  hook: (typeof HOOKS)[number],
  paths?: readonly string[]
) =>
  "#!/bin/sh\n" +
  // A missing record must never turn a partial install into a legacy hook.
  (paths ? `# Simple Changes: ${INSTALLATION}\n` : "") +
  [...(paths ?? installation), claim.path, claim.claimId, claim.owner.agentId]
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
    const hooksPath = (...scope: string[]) =>
      git(claim.path, "config", ...scope, "-z", "--get-all", "core.hooksPath");
    const configured = hooksPath();
    if (configured.status === 0 && configured.stdout === `${path}\0`) {
      const local = hooksPath("--worktree");
      if (
        local.status !== 0 ||
        local.stdout !== configured.stdout ||
        !managedScripts(claim, path, true)
      ) {
        return false;
      }
      accessSync(join(path, "post-merge"), constants.X_OK);
      return true;
    }
    if (configured.status !== 1 || !currentHelper(installation)) {
      return false;
    }
    if (
      readdirSync(join(claim.commonGitDirectory, "hooks")).some(
        (name) => !name.endsWith(".sample")
      )
    ) {
      return false;
    }
    mkdirSync(path, { mode: 0o700 });
    const file = join(path, "post-merge");
    try {
      writeFileSync(join(path, INSTALLATION), JSON.stringify(installation), {
        flag: "wx",
        mode: 0o600,
      });
      writeFileSync(file, script(claim, "post-merge", installation), {
        flag: "wx",
        mode: 0o700,
      });
    } catch {
      rmdirSync(path);
      return false;
    }
    if (
      git(claim.path, "config", "--worktree", "core.hooksPath", path).status ===
      0
    ) {
      return true;
    }
    // A failed config command can still have changed the setting.
    if (
      git(claim.path, "config", "--worktree", "--get-all", "core.hooksPath")
        .status === 1
    ) {
      removeScripts(claim, path);
    }
    return false;
  } catch {
    return false;
  }
}

// Never resolve or execute recorded paths during cleanup. A legacy
// install has no separate record of its paths,
// so only an exact match to the current installation is safe to remove.
const installedPaths = (file: string): string[] | null => {
  if (!lstatSync(file).isFile()) {
    return null;
  }
  const bytes = readFileSync(file);
  const paths: unknown = JSON.parse(bytes.toString());
  return Array.isArray(paths) &&
    paths.length === 2 &&
    paths.every((value) => typeof value === "string" && isAbsolute(value)) &&
    paths[1].endsWith("/claim-post-commit.ts") &&
    bytes.equals(Buffer.from(JSON.stringify(paths)))
    ? paths
    : null;
};

// A matching wrapper alone does not establish that an older helper will
// honor the opt-out. Check the installed files without running either.
const currentHelper = ([runtime, helper]: readonly string[]) => {
  if (
    !(
      runtime &&
      helper &&
      statSync(runtime).isFile() &&
      lstatSync(helper).isFile()
    )
  ) {
    return false;
  }
  accessSync(runtime, constants.X_OK);
  return readFileSync(helper).equals(readFileSync(installation[1]));
};

// Leave edits, extra files, links and partial installs for the owner.
const managedScripts = (
  claim: WorktreeClaim,
  path: string,
  checkRuntime = false
) => {
  if (!lstatSync(path).isDirectory()) {
    return null;
  }
  const names = readdirSync(path);
  const hooks = HOOKS.filter((hook) => names.includes(hook));
  const recorded = names.includes(INSTALLATION);
  const paths = recorded ? installedPaths(join(path, INSTALLATION)) : undefined;
  return paths !== null &&
    hooks.includes("post-merge") &&
    (!recorded || hooks.length === 1) &&
    hooks.length + Number(recorded) === names.length &&
    hooks.every((hook) => {
      const file = join(path, hook);
      return (
        lstatSync(file).isFile() &&
        readFileSync(file).equals(Buffer.from(script(claim, hook, paths)))
      );
    }) &&
    (!checkRuntime || currentHelper(paths ?? installation))
    ? names
    : null;
};

function removeScripts(claim: WorktreeClaim, path: string) {
  for (const hook of managedScripts(claim, path) ?? []) {
    unlinkSync(join(path, hook));
  }
  rmdirSync(path);
}

export function removeClaimCommitHook(claim: WorktreeClaim) {
  try {
    const path = hookPath(claim);
    if (!(path && managedScripts(claim, path))) {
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
      config.stdout === `${path}\n` &&
      git(
        claim.path,
        "config",
        "--worktree",
        "--fixed-value",
        "--unset",
        "core.hooksPath",
        path
      ).status === 0
    ) {
      removeScripts(claim, path);
    }
  } catch {
    // A human edit or missing checkout is never a reason to replace a hook.
  }
}
