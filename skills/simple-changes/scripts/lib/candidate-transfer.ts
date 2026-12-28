import { lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { spawnSync } from "bun";
import {
  checkoutIsClean,
  completeIndex,
  outsideIndexHold,
} from "./git-complete.ts";
import { sha256, sha256Json } from "./hash.ts";
import { repositoryDirectories } from "./inventory.ts";
import { loopLeasePath, loopLockPath } from "./loop-lease-core.ts";
import {
  checkScope,
  isDigest,
  type NativeChannel,
  type RunScope,
  withNativeDecision,
} from "./native-evidence.ts";
import { gitExecutable, runGitBytes } from "./process.ts";
import { withReadOnlyGit } from "./read-only-git.ts";
import { redactSecrets } from "./redact.ts";
import { readWorktreeCoordination } from "./worktree-coordination.ts";

export interface TransferWitness extends NativeChannel {
  readonly allowContent: (paths: readonly string[], patch: string) => boolean;
  // Authenticated host must check both ends, including prior owner release,
  // actor eligibility and environment compatibility outside the checkout.
  readonly idleAndCompatible: (directory: string, scope: RunScope) => boolean;
  readonly verifyEvidence: (
    scope: RunScope,
    tree: string,
    evidence: CandidateEvidence
  ) => boolean;
}
export interface CandidateEvidence {
  checksDigest: string;
  environmentDigest: string;
  reviewDigest: string;
}
const unsafePath =
  /(?:^|\/)(?:\.|-)|[\\:\p{Cc}]|\.(?:pem|pfx|key|env)$|(?:^|\/)(?:credentials|secrets?)(?:[./]|$)/iu;
const privateData =
  /-----BEGIN .*PRIVATE KEY-----|:\/\/[^/\s]+@|^GIT binary patch$/mu;
const maxBytes = 4 * 1024 * 1024;

const read = (directory: string, args: string[]) => {
  const result = runGitBytes(directory, [
    "--no-replace-objects",
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    ...args,
  ]);
  if (result.exitCode !== 0 || result.stdout.length > maxBytes) {
    throw new Error("Incomplete candidate observation");
  }
  return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(
    result.stdout
  );
};

const idle = (directory: string, scope: RunScope, witness: TransferWitness) => {
  checkScope(scope);
  if (witness.repositoryAt(directory) !== scope.repository) {
    throw new Error("Repository mismatch");
  }
  const { commonGitDirectory: common, gitDirectory } = repositoryDirectories(
    directory,
    directory
  );
  const state = join(common, "simple-changes");
  if (
    lstatSync(state, { throwIfNoEntry: false }) &&
    (!lstatSync(state).isDirectory() ||
      readdirSync(state).some((name) => name.startsWith("prepare-")))
  ) {
    throw new Error(
      "Transfer requires verified idle custody. Inspect pending worktree preparation."
    );
  }
  const locks = [
    loopLeasePath(common),
    join(gitDirectory, "index.lock"),
    loopLockPath(common),
    join(common, "simple-changes", "worktree-coordination.lock"),
    join(common, "index.lock"),
  ];
  if (
    locks.some((path) => lstatSync(path, { throwIfNoEntry: false })) ||
    readWorktreeCoordination(directory).claims.some(
      (claim) => claim.state !== "released"
    ) ||
    witness.idleAndCompatible(directory, scope) !== true
  ) {
    throw new Error(
      "Transfer requires verified idle custody and a compatible environment"
    );
  }
  if (
    read(directory, ["rev-parse", "--verify", "HEAD"]) !== `${scope.head}\n`
  ) {
    throw new Error("Source head changed");
  }
  read(directory, ["merge-base", "--is-ancestor", scope.target, scope.head]);
  return common;
};

const validatedPaths = (paths: readonly string[]) => {
  const sorted = [...paths].sort();
  if (
    !sorted.length ||
    new Set(sorted).size !== sorted.length ||
    sorted.some(
      (path) =>
        typeof path !== "string" ||
        !path ||
        path.startsWith("/") ||
        unsafePath.test(path)
    )
  ) {
    throw new Error("Invalid candidate paths");
  }
  return sorted;
};

// Git reconstructs in a private temporary object store. There is no checkout,
// no source index write and no opportunity to transfer Git configuration.
const reconstruct = (
  common: string,
  head: string,
  patch: string,
  paths: string[]
) => {
  const objects = join(common, "objects");
  if (objects.includes(delimiter)) {
    throw new Error("Unsupported object directory");
  }
  const scratch = mkdtempSync(join(tmpdir(), "sc-transfer-"));
  try {
    const git = (args: string[], input?: string) => {
      const result = spawnSync([gitExecutable(), ...args], {
        cwd: scratch,
        env: {
          ...process.env,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
          GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
        stderr: "pipe",
        stdin: input === undefined ? "ignore" : Buffer.from(input),
        stdout: "pipe",
      });
      if (result.exitCode !== 0) {
        throw new Error("Candidate reconstruction refused");
      }
      return new TextDecoder("utf8", { fatal: true }).decode(result.stdout);
    };
    git([
      "init",
      "--bare",
      "--quiet",
      "--template=",
      `--object-format=${head.length === 40 ? "sha1" : "sha256"}`,
    ]);
    git(["read-tree", head]);
    git(["apply", "--cached", "--whitespace=error", "-"], patch);
    const changed = git([
      "diff",
      "--cached",
      "--no-renames",
      "--name-only",
      "-z",
      head,
    ]);
    if (
      !changed.endsWith("\0") ||
      sha256Json(changed.slice(0, -1).split("\0").sort()) !== sha256Json(paths)
    ) {
      throw new Error("Candidate paths changed");
    }
    const raw = git(["diff", "--cached", "--no-renames", "--raw", "-z", head]);
    const records = raw.split("\0");
    if (
      records.length !== paths.length * 2 + 1 ||
      paths.some((_, i) => !regular.test(records[i * 2] ?? ""))
    ) {
      throw new Error("Only ordinary files may transfer");
    }
    const tree = git(["write-tree"]).trim();
    if (tree.length !== head.length || !oid.test(tree)) {
      throw new Error("Candidate tree missing");
    }
    return { index: git(["ls-files", "--stage", "-z"]), tree };
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
};
const oid = /^[a-f0-9]+$/u;
const regular = /^:(?:000000|100644|100755) (?:000000|100644|100755) /u;
const patchArgs = [
  "diff",
  "--cached",
  "--no-color",
  "--no-renames",
  "--no-ext-diff",
  "--no-textconv",
  "--full-index",
  "--binary",
  "HEAD",
  "--",
];
const assertIndex = (directory: string, index: string) => {
  const complete = completeIndex(directory);
  if (
    "unreadable" in complete ||
    complete.entries.some(
      (entry) =>
        entry.stage !== 0 ||
        entry.intentToAdd ||
        entry.assumeUnchanged ||
        entry.skipWorktree ||
        entry.mode === "160000" ||
        !entry.storedName.equals(Buffer.from(entry.name))
    )
  ) {
    throw new Error("Inexact staged evidence");
  }
  const expected = complete.entries
    .map((entry) => `${entry.mode} ${entry.objectId} 0\t${entry.name}\0`)
    .join("");
  if (expected !== index) {
    throw new Error("Reconstruction differs from the complete source index");
  }
};
const inspect = (
  directory: string,
  scope: RunScope,
  witness: TransferWitness,
  paths: string[],
  patch: string,
  evidence: CandidateEvidence,
  source = false
) => {
  const common = idle(directory, scope, witness);
  const selected = validatedPaths(paths);
  if (
    ![
      evidence.reviewDigest,
      evidence.checksDigest,
      evidence.environmentDigest,
    ].every(isDigest)
  ) {
    throw new Error("Missing evidence digest");
  }
  if (
    !patch ||
    Buffer.byteLength(patch) > maxBytes ||
    redactSecrets(patch) !== patch ||
    privateData.test(patch) ||
    witness.allowContent(Object.freeze([...selected]), patch) !== true
  ) {
    throw new Error("Candidate content refused");
  }
  const { tree, index } = reconstruct(common, scope.head, patch, selected);
  if (witness.verifyEvidence(scope, tree, evidence) !== true) {
    throw new Error("Review or check evidence unverified");
  }
  if (source) {
    assertIndex(directory, index);
  }

  return {
    evidence: {
      checksDigest: evidence.checksDigest,
      environmentDigest: evidence.environmentDigest,
      reviewDigest: evidence.reviewDigest,
    },
    patchSha256: sha256(patch),
    paths: selected,
    scope: {
      head: scope.head,
      repository: scope.repository,
      run: scope.run,
      target: scope.target,
    },
    tree,
    version: 1,
  };
};
type Manifest = ReturnType<typeof inspect>;
export interface PortableCandidate {
  manifest: Manifest;
  patch: string;
}

export const exportCandidate = (
  directory: string,
  scope: RunScope,
  witness: TransferWitness,
  paths: string[],
  evidence: CandidateEvidence
) =>
  withReadOnlyGit(() => {
    const patch = read(directory, patchArgs);
    const manifest = inspect(
      directory,
      scope,
      witness,
      paths,
      patch,
      evidence,
      true
    );
    const pin = sha256Json(manifest);
    return withNativeDecision(witness, "export", scope, { pin }, () => {
      idle(directory, scope, witness);
      if (
        read(directory, patchArgs) !== patch ||
        sha256Json(
          inspect(directory, scope, witness, paths, patch, evidence, true)
        ) !== pin
      ) {
        throw new Error("Staged candidate moved");
      }
      return { candidate: { manifest, patch }, pin };
    });
  }, true);

// The caller supplies the independent transport pin and the destination's
// verified evidence, never the sender's account, lease or execution identity.
export const verifyCandidate = (
  directory: string,
  scope: RunScope,
  witness: TransferWitness,
  candidate: PortableCandidate,
  pin: string,
  expected: CandidateEvidence
) =>
  withReadOnlyGit(() => {
    const { manifest, patch } = candidate;
    if (
      !isDigest(pin) ||
      sha256Json(manifest) !== pin ||
      sha256(patch) !== manifest.patchSha256
    ) {
      throw new Error("Candidate digest mismatch");
    }
    const rebuilt = inspect(
      directory,
      scope,
      witness,
      manifest.paths,
      patch,
      expected
    );
    if (sha256Json(rebuilt) !== pin) {
      throw new Error("Candidate scope, evidence or tree changed");
    }
    return withNativeDecision(witness, "receive", scope, { pin }, () => {
      idle(directory, scope, witness);
      if (
        !checkoutIsClean(directory) ||
        outsideIndexHold(directory) !== null ||
        witness.verifyEvidence(scope, rebuilt.tree, expected) !== true ||
        read(directory, [
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
          "--ignored",
          "--ignore-submodules=none",
        ])
      ) {
        throw new Error("Destination checkout must be clean");
      }
      if (
        sha256Json({ ...rebuilt, evidence: expected }) !== pin ||
        sha256Json(candidate.manifest) !== pin ||
        sha256(candidate.patch) !== manifest.patchSha256
      ) {
        throw new Error("Candidate changed during decision");
      }
      return {
        adopted: false,
        pin,
        remaining: [
          "new native author",
          "current exact-head review and checks",
          "publication approval",
        ],
        tree: rebuilt.tree,
        verifiedEvidence: { ...rebuilt.evidence },
      };
    });
  }, true);
