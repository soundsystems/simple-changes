import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const LOCAL_TARGET = /^(?:refs\/heads\/|refs\/remotes\/).+$/u;
const ENTRY = /^(100644|100755) blob ([0-9a-f]{40}|[0-9a-f]{64})\t(.+)$/u;
const MAX_GIT_OUTPUT = 16 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const environment = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))
  ),
  GIT_GRAFT_FILE: "/dev/null/no-grafts",
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
  LC_ALL: "C",
};

function git(repository: string, args: string[], input?: string): string {
  const result = spawnSync("git", ["-C", repository, ...args], {
    env: environment,
    input,
    maxBuffer: MAX_GIT_OUTPUT,
    timeout: 30_000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`Could not read the complete local Git ${args[0]} result.`);
  }
  try {
    return decoder.decode(result.stdout);
  } catch (cause) {
    throw new Error("Git output has a path that is not valid UTF-8.", {
      cause,
    });
  }
}

function isPortablePath(path: string): boolean {
  return (
    ![...path].some((character) => {
      const code = character.charCodeAt(0);
      return (
        code < 32 || code === 127 || character === "\\" || character === ":"
      );
    }) &&
    path
      .split("/")
      .every(
        (part) =>
          part && part !== "." && part !== ".." && part.toLowerCase() !== ".git"
      )
  );
}

function validatedTarget(repository: string, targetRef: string, sha: string) {
  if (
    git(repository, [
      "rev-parse",
      "--verify",
      `${targetRef}^{commit}`,
    ]).trim() !== sha
  ) {
    throw new Error(
      "The recorded target no longer matches the expected commit."
    );
  }
}

export function committedSourceManifest(
  repository: string,
  targetRef: string,
  commit: string
) {
  if (!(LOCAL_TARGET.test(targetRef) && FULL_OID.test(commit))) {
    throw new Error(
      "Use a fully qualified local target ref and full commit ID."
    );
  }
  git(repository, ["check-ref-format", targetRef]);
  const tree = git(repository, [
    "rev-parse",
    "--verify",
    `${commit}^{tree}`,
  ]).trim();
  if (!FULL_OID.test(tree) || tree.length !== commit.length) {
    throw new Error("Git did not return a complete committed tree ID.");
  }
  // Require a real branch ref rather than an attached or detached checkout.
  validatedTarget(repository, targetRef, commit);
  const listed = git(repository, ["ls-tree", "-rz", "--full-tree", tree]);
  if (!listed.endsWith("\0")) {
    throw new Error("Missing or incomplete Git tree entries.");
  }
  const entries: { blob: string; mode: string; path: string }[] = [];
  const paths = new Set<string>();
  for (const line of listed.slice(0, -1).split("\0")) {
    const match = ENTRY.exec(line);
    if (!match) {
      throw new Error(
        "Only regular Git blobs are supported; symlinks and gitlinks are refused."
      );
    }
    const [, mode, blob, path] = match;
    if (
      !(mode && blob && path) ||
      blob.length !== commit.length ||
      !isPortablePath(path) ||
      paths.has(path)
    ) {
      throw new Error(
        "The committed tree has a path or object that cannot be safely represented."
      );
    }
    paths.add(path);
    entries.push({ blob, mode, path });
  }
  const objects = [...new Set(entries.map(({ blob }) => blob))];
  const checked = git(
    repository,
    ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
    `${objects.join("\n")}\n`
  );
  if (checked !== objects.map((oid) => `${oid} blob\n`).join("")) {
    throw new Error(
      "At least one committed blob is missing or does not match its recorded type."
    );
  }
  validatedTarget(repository, targetRef, commit);
  const source = { commit, entries, targetRef, tree };
  return {
    ...source,
    kind: "committed-source-manifest" as const,
    sourceDigest: createHash("sha256")
      .update(JSON.stringify(source))
      .digest("hex"),
  };
}

if (import.meta.main) {
  const [repository, ref, commit, surplus] = process.argv.slice(2);
  try {
    if (!(repository && ref && commit) || surplus !== undefined) {
      throw new Error(
        "Usage: bun committed-source-manifest.ts REPOSITORY TARGET_REF FULL_COMMIT"
      );
    }
    process.stdout.write(
      `${JSON.stringify(committedSourceManifest(repository, ref, commit))}\n`
    );
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : "Could not build the manifest."}\n`
    );
    process.exitCode = 1;
  }
}
