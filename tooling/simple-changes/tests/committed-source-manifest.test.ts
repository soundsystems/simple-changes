import { expect, test } from "bun:test";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { committedSourceManifest } from "../../../skills/simple-changes/scripts/committed-source-manifest.ts";
import { createTestRepository, git } from "./helpers.ts";

const SHA256 = /^[a-f0-9]{64}$/u;

test("pins the committed tree without exporting dirty, staged, or ignored files", () => {
  const { root, cleanup } = createTestRepository();
  try {
    writeFileSync(join(root, ".gitignore"), ".env.local\n");
    writeFileSync(join(root, "build.sh"), "#!/bin/sh\n");
    git(root, ["add", ".gitignore", "build.sh"]);
    git(root, ["update-index", "--chmod=+x", "build.sh"]);
    git(root, ["commit", "-m", "Commit build input"]);
    const commit = git(root, ["rev-parse", "HEAD"]);
    const manifest = committedSourceManifest(root, "refs/heads/main", commit);
    writeFileSync(join(root, ".env.local"), "not committed");
    writeFileSync(join(root, "README.md"), "dirty text");
    writeFileSync(join(root, "staged.txt"), "staged only");
    git(root, ["add", "staged.txt"]);
    const status = git(root, ["status", "--short", "--ignored"]);
    expect(committedSourceManifest(root, "refs/heads/main", commit)).toEqual(
      manifest
    );
    expect(manifest.entries.map((entry) => [entry.path, entry.mode])).toEqual([
      [".gitignore", "100644"],
      ["README.md", "100644"],
      ["build.sh", "100755"],
    ]);
    expect(manifest.entries[1]?.blob).toBe(
      git(root, ["rev-parse", `${commit}:README.md`])
    );
    expect(manifest.sourceDigest).toMatch(SHA256);
    expect(git(root, ["status", "--short", "--ignored"])).toBe(status);
    expect(readFileSync(join(root, ".env.local"), "utf8")).toBe(
      "not committed"
    );
    git(root, ["commit", "-m", "Advance target"]);
    expect(() =>
      committedSourceManifest(root, "refs/heads/main", commit)
    ).toThrow("target no longer matches");
    expect(() => committedSourceManifest(root, "HEAD", commit)).toThrow(
      "fully qualified"
    );
    expect(() =>
      committedSourceManifest(root, "refs/heads/main", "HEAD")
    ).toThrow("full commit ID");
  } finally {
    cleanup();
  }
});

test("refuses symlinks and gitlinks rather than giving them manifest authority", () => {
  const { root, cleanup } = createTestRepository();
  try {
    const base = git(root, ["rev-parse", "HEAD"]);
    git(root, [
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${base},nested-project`,
    ]);
    git(root, ["commit", "-m", "Add gitlink"]);
    expect(() =>
      committedSourceManifest(
        root,
        "refs/heads/main",
        git(root, ["rev-parse", "HEAD"])
      )
    ).toThrow("symlinks and gitlinks");
    git(root, ["update-index", "--force-remove", "nested-project"]);
    symlinkSync("../outside.txt", join(root, "outside-link"));
    git(root, ["add", "outside-link"]);
    git(root, ["commit", "-m", "Add symlink"]);
    expect(() =>
      committedSourceManifest(
        root,
        "refs/heads/main",
        git(root, ["rev-parse", "HEAD"])
      )
    ).toThrow("symlinks and gitlinks");
  } finally {
    cleanup();
  }
});

test("verifies all committed entries even when archive attributes would omit one", () => {
  const { root, cleanup } = createTestRepository();
  try {
    writeFileSync(join(root, ".gitattributes"), "README.md export-ignore\n");
    git(root, ["add", ".gitattributes"]);
    git(root, ["commit", "-m", "Mark README as absent from archives"]);
    const commit = git(root, ["rev-parse", "HEAD"]);
    const tree = git(root, ["ls-tree", "-r", "--name-only", commit]);
    expect(
      committedSourceManifest(root, "refs/heads/main", commit).entries.map(
        ({ path }) => path
      )
    ).toEqual(tree.split("\n"));
    const archive = git(root, ["archive", "--format=tar", commit]);
    expect(archive).not.toContain("README.md\0");
    expect(archive).toContain(".gitattributes");
  } finally {
    cleanup();
  }
});
