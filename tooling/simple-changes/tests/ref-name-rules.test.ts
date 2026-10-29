import { describe, expect, test } from "bun:test";
import { spawnSync } from "bun";
import { validRefName } from "../../../skills/simple-changes/scripts/lib/local-target-sync.ts";

/**
 * Finalize reads the branch a reservation record names by Git's own
 * ref-name rules, mirrored in `validRefName`; Git itself is the judge here:
 * `git check-ref-format <name>` exits 0 for a valid name and 1 for one it
 * refuses.
 */

const gitAccepts = (name: string): boolean => {
  const { exitCode, stderr } = spawnSync(["git", "check-ref-format", name], {
    stderr: "pipe",
    stdout: "pipe",
  });
  if (exitCode !== 0 && exitCode !== 1) {
    throw new Error(
      `git check-ref-format ${JSON.stringify(name)} exited ${exitCode}: ${new TextDecoder().decode(stderr)}`
    );
  }
  return exitCode === 0;
};

const NAMES = [
  "refs/heads/main",
  "refs/heads/feature/x",
  "refs/heads/-dash",
  "refs/heads/HEAD",
  "refs/heads/@",
  "refs/heads/a@b",
  "refs/heads/a@{b",
  "refs/heads/@{-1}",
  "refs/heads/main.",
  "refs/heads/.main",
  "refs/heads/a/.b",
  "refs/heads/a./b",
  "refs/heads/m.n",
  "refs/heads/m..n",
  "refs/heads/a..",
  "refs/heads/a/..",
  "refs/heads/.",
  "refs/heads/..",
  "refs/heads/main.lock",
  "refs/heads/main.lock/x",
  "refs/heads/a.lock.b",
  "refs/heads/x.lockx",
  "refs/heads/.lock",
  "refs/heads/lock",
  "refs/heads//main",
  "refs/heads/main/",
  "/refs/heads/main",
  "refs//x",
  "refs/",
  "refs",
  "main",
  "a/b",
  "@",
  "refs/@",
  "refs/heads/main\r",
  "refs/heads/main\n",
  "refs/heads/mäin",
  "refs/heads/\u{1F600}",
  "refs/heads/﻿main",
  "refs/heads/ma in",
  "refs/heads/(main)",
  "refs/tags/v1",
  "refs/remotes/origin/main",
];

describe("ref names by Git's own rules", () => {
  test.each(NAMES.map((name) => [JSON.stringify(name), name]))(
    "%s: judged as git check-ref-format judges it",
    (_, name) => {
      expect(validRefName(name)).toBe(gitAccepts(name));
    }
  );

  test("every ASCII character inside a component: judged as git check-ref-format judges it", () => {
    const mismatches: string[] = [];
    for (let code = 1; code < 0x80; code += 1) {
      for (const name of [
        `refs/heads/a${String.fromCharCode(code)}b`,
        `refs/heads/${String.fromCharCode(code)}`,
      ]) {
        if (validRefName(name) !== gitAccepts(name)) {
          mismatches.push(JSON.stringify(name));
        }
      }
    }
    expect(mismatches).toEqual([]);
  });

  test("a NUL, which no argument can carry to Git, is refused", () => {
    expect(validRefName("refs/heads/ma\u0000in")).toBe(false);
  });
});
