import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifiedGitDirectories } from "./git-location.ts";
import type { WorktreeClaim } from "./types.ts";

const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", args, { cwd, encoding: "utf8", timeout: 3000 });
const hooksPath = (cwd: string, ...scope: string[]) =>
  git(cwd, "config", ...scope, "-z", "--get-all", "core.hooksPath");
const isHooksPathUnset = (result: ReturnType<typeof hooksPath>) =>
  result.status === 1 && !result.stdout && !result.stderr;
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const CLAIM_ID = /^claim-[a-f0-9-]+$/;
const hookPath = (claim: WorktreeClaim) => {
  if (process.platform === "win32" || !CLAIM_ID.test(claim.claimId)) {
    return;
  }
  const dir = git(claim.path, "rev-parse", "--absolute-git-dir");
  if (dir.status !== 0 || dir.stderr || !dir.stdout.endsWith("\n")) {
    throw new Error("Cannot locate the claim's Git directory.");
  }
  const { commonGitDirectory: common, gitDirectory: metadata } =
    verifiedGitDirectories(
      claim.path,
      {
        commonGitDirectory: claim.commonGitDirectory,
        gitDirectory: dir.stdout,
      },
      claim.path
    );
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
    const configured = hooksPath(claim.path);
    if (configured.status === 0 && configured.stdout === `${path}\0`) {
      const local = hooksPath(claim.path, "--worktree");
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
    return writeClaimHook(claim, path);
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

// A prior write may have stopped after recording this installation.
// Resume only that exact metadata-only state. Never replace a script.
function writeClaimHook(claim: WorktreeClaim, path: string) {
  const metadata = join(path, INSTALLATION);
  try {
    try {
      mkdirSync(path, { mode: 0o700 });
      writeFileSync(metadata, JSON.stringify(installation), {
        flag: "wx",
        mode: 0o600,
      });
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "EEXIST" ||
        !lstatSync(path).isDirectory() ||
        readdirSync(path).length !== 1 ||
        JSON.stringify(installedPaths(metadata)) !==
          JSON.stringify(installation)
      ) {
        throw error;
      }
    }
    writeFileSync(
      join(path, "post-merge"),
      script(claim, "post-merge", installation),
      {
        flag: "wx",
        mode: 0o700,
      }
    );
    if (
      git(claim.path, "config", "--worktree", "core.hooksPath", path).status ===
      0
    ) {
      return true;
    }
    // A failed config command can still have changed the setting.
    if (isHooksPathUnset(hooksPath(claim.path, "--worktree"))) {
      removeScripts(claim, path);
      return false;
    }
  } catch {
    // Failed writes and partial cleanup also require inspection.
  }
  process.stderr.write(
    `Claim hook installation incomplete. Inspect ${JSON.stringify(path)} before retrying. Use explicit author attestation.\n`
  );
  return false;
}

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

function clearClaimHookPath(cwd: string, path: string) {
  const config = hooksPath(cwd, "--worktree");
  return (
    config.status === 0 &&
    !config.stderr &&
    config.stdout === `${path}\0` &&
    git(
      cwd,
      "config",
      "--worktree",
      "--fixed-value",
      "--unset",
      "core.hooksPath",
      path
    ).status === 0 &&
    isHooksPathUnset(hooksPath(cwd, "--worktree"))
  );
}

export function removeClaimCommitHook(
  claim: WorktreeClaim
): "absent" | "removed" | "retained" {
  let path: string | undefined;
  try {
    path = hookPath(claim);
    if (!path) {
      return "absent";
    }
    if (!lstatSync(path, { throwIfNoEntry: false })) {
      // A missing directory can still be configured and mask shared hooks.
      const config = hooksPath(claim.path);
      if (
        isHooksPathUnset(config) ||
        (config.status === 0 &&
          !config.stderr &&
          config.stdout.endsWith("\0") &&
          !config.stdout.split("\0").includes(path))
      ) {
        return "absent";
      }
    } else if (
      managedScripts(claim, path) &&
      clearClaimHookPath(claim.path, path)
    ) {
      removeScripts(claim, path);
      return "removed";
    }
  } catch {
    // A human edit or missing checkout is never a reason to replace a hook.
  }
  process.stderr.write(
    `Claim hook cleanup could not be confirmed. Inspect core.hooksPath and ${JSON.stringify(path ?? claim.path)}.\n`
  );
  return "retained";
}
