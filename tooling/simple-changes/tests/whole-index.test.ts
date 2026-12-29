import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "bun";
import {
  checkoutIsClean,
  checkoutIsCleanOutside,
  completeIndex,
  hiddenIndexChange,
} from "../../../skills/simple-changes/scripts/lib/git-complete.ts";
import { parseIndexFile } from "../../../skills/simple-changes/scripts/lib/index-file.ts";
import { type FakeGitLoss, runWithFakeGit } from "./fake-git.ts";
import {
  createTestRepository,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

setDefaultTimeout(
  Number(process.env.SIMPLE_CHANGES_TEST_TIMEOUT_MS ?? "") || 60_000
);

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.reverse()) {
    cleanup();
  }
  cleanups = [];
});

const repository = (init: string[] = []): TestRepository => {
  const fixture = createTestRepository();
  cleanups.push(fixture.cleanup);
  if (init.length === 0) {
    return fixture;
  }
  // A repository in another object format starts over in the same place.
  rmSync(fixture.root, { force: true, recursive: true });
  mkdirSync(fixture.root);
  git(fixture.root, ["init", "-q", "-b", "main", ...init]);
  git(fixture.root, ["config", "user.name", "Simple Changes Tests"]);
  git(fixture.root, ["config", "user.email", "tests@simple-changes.invalid"]);
  writeFixture(fixture.root, "README.md", "# Fixture\n");
  git(fixture.root, ["add", "README.md"]);
  git(fixture.root, ["commit", "-q", "-m", "Initial fixture"]);
  return fixture;
};

// Git with raw bytes on its standard input.
const gitWithInput = (cwd: string, args: string[], input: Buffer): string => {
  const result = spawnSync(["git", "-C", cwd, ...args], {
    stderr: "pipe",
    stdin: input,
    stdout: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${new TextDecoder().decode(result.stderr)}`
    );
  }
  return new TextDecoder().decode(result.stdout).trim();
};

// What `ls-files --stage -v -z` lists, one `<tag> <mode> <ID> <stage>\t<name>`
// per entry.
const listed = (root: string, sparse = false): string[] =>
  spawnSync(
    [
      "git",
      "-C",
      root,
      "ls-files",
      "--stage",
      "-v",
      "-z",
      ...(sparse ? ["--sparse"] : []),
    ],
    { stderr: "pipe", stdout: "pipe" }
  )
    .stdout.toString()
    .split("\0")
    .slice(0, -1);

const asListed = (root: string): string[] => {
  const index = completeIndex(root);
  if ("unreadable" in index) {
    throw new Error(index.unreadable);
  }
  return index.entries.map(
    (entry) =>
      `${entry.tag} ${entry.mode} ${entry.objectId} ${entry.stage}\t${entry.name}`
  );
};

const libraryPath = (name: string): string =>
  fileURLToPath(
    new URL(
      `../../../skills/simple-changes/scripts/lib/${name}`,
      import.meta.url
    )
  );

/**
 * A repository whose index holds every kind of entry Git writes: cached,
 * marked skip-worktree, assume-unchanged or both, intent-to-add, unmerged
 * at three stages, a name longer than the 4095 bytes an entry's length
 * field holds, and a name that is not UTF-8.
 */
const everyEntry = (init: string[] = []) => {
  const { root } = repository(init);
  writeFixture(root, "a.txt", "a\n");
  writeFixture(root, "b/c.txt", "c\n");
  writeFixture(root, "b/d e.txt", "d\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "Files"]);
  const blob = gitWithInput(
    root,
    ["hash-object", "-w", "--stdin"],
    Buffer.from("x\n")
  );
  const long = `${Array.from({ length: 18 }, (_, at) => `d${at}${"x".repeat(250)}`).join("/")}/f.txt`;
  gitWithInput(
    root,
    ["update-index", "--index-info"],
    Buffer.concat([
      Buffer.from(`100644 ${blob} 0\t${long}\n100644 ${blob} 0\tlossy-`),
      Buffer.from([0x80, 0x0a]),
      Buffer.from(
        `100644 ${blob} 1\tz.txt\n100644 ${blob} 2\tz.txt\n100755 ${blob} 3\tz.txt\n`
      ),
    ])
  );
  writeFixture(root, "added.txt", "");
  git(root, ["add", "--intent-to-add", "added.txt"]);
  git(root, ["update-index", "--skip-worktree", "b/c.txt"]);
  git(root, ["update-index", "--assume-unchanged", "a.txt"]);
  // One mark per call: update-index applies only the first it is given.
  git(root, ["update-index", "--skip-worktree", "README.md"]);
  git(root, ["update-index", "--assume-unchanged", "README.md"]);
  return { long, root };
};

describe("a checkout's whole index, read once and checked against its index file", () => {
  test("lists every entry the index file stores, in each version and object format (control)", () => {
    for (const init of [[], ["--object-format=sha256"]]) {
      const { long, root } = everyEntry(init);
      for (const version of ["2", "3", "4"]) {
        // Version 2 cannot store skip-worktree or intent-to-add, so Git
        // keeps version 3 for it.
        git(root, ["update-index", "--index-version", version]);
        expect(asListed(root)).toEqual(listed(root));
      }
      const index = completeIndex(root);
      if ("unreadable" in index) {
        throw new Error(index.unreadable);
      }
      expect(index.entries).toHaveLength(10);
      const flags = Object.fromEntries(
        index.entries.map((entry) => [
          entry.name,
          [entry.assumeUnchanged, entry.skipWorktree],
        ])
      );
      expect(flags).toMatchObject({
        "a.txt": [true, false],
        "b/c.txt": [false, true],
        "b/d e.txt": [false, false],
        "README.md": [true, true],
      });
      expect(
        index.entries
          .filter((entry) => entry.name === "z.txt")
          .map((entry) => entry.stage)
      ).toEqual([1, 2, 3]);
      expect(index.entries.some((entry) => entry.name === long)).toBe(true);
      expect(
        index.entries.find((entry) => entry.name.startsWith("lossy-"))
          ?.storedName
      ).toEqual(Buffer.concat([Buffer.from("lossy-"), Buffer.from([0x80])]));
    }
  });

  test("a large version 4 index split into blocks Git reads in parallel is read whole", () => {
    // Git starts each block's first name afresh in version 4, and records
    // where blocks start (IEOT) and where entries end (EOIE).
    const { root } = repository();
    const blob = gitWithInput(
      root,
      ["hash-object", "-w", "--stdin"],
      Buffer.from("x\n")
    );
    const lines = Array.from(
      { length: 25_000 },
      (_, at) =>
        `100644 ${blob} 0\tdir${Math.floor(at / 100)}/sub/file-${String(at).padStart(6, "0")}.txt\n`
    ).join("");
    gitWithInput(root, ["update-index", "--index-info"], Buffer.from(lines));
    git(root, [
      "-c",
      "index.threads=4",
      "-c",
      "index.recordOffsetTable=true",
      "-c",
      "index.recordEndOfIndexEntries=true",
      "update-index",
      "--index-version",
      "4",
    ]);
    const stored = readFileSync(join(root, ".git", "index"));
    expect(stored.includes(Buffer.from("IEOT"))).toBe(true);

    expect(asListed(root)).toEqual(listed(root));
  });

  test("keeps the intent-to-add bit in versions 3 and 4, and a version 2 entry has none", () => {
    for (const [init, hashBytes] of [
      [[], 20],
      [["--object-format=sha256"], 32],
    ] as const) {
      const { root } = repository([...init]);
      writeFixture(root, "added.txt", "");
      git(root, ["add", "--intent-to-add", "added.txt"]);
      const stored = () => {
        const bytes = readFileSync(join(root, ".git", "index"));
        const index = parseIndexFile(bytes, hashBytes);
        if ("unreadable" in index) {
          throw new Error(index.unreadable);
        }
        return {
          intents: index.entries.map((entry) => [
            entry.name.toString(),
            entry.intentToAdd,
          ]),
          version: bytes.readUInt32BE(4),
        };
      };
      const read = () => {
        const index = completeIndex(root);
        if ("unreadable" in index) {
          throw new Error(index.unreadable);
        }
        return index.entries.map((entry) => [entry.name, entry.intentToAdd]);
      };
      const intents = [
        ["README.md", false],
        ["added.txt", true],
      ];
      for (const version of [3, 4]) {
        git(root, ["update-index", "--index-version", String(version)]);
        expect([hashBytes, stored(), read()]).toEqual([
          hashBytes,
          { intents, version },
          intents,
        ]);
      }
      // Only an extended entry, which version 2 cannot store, has the bit.
      git(root, ["rm", "-q", "--cached", "added.txt"]);
      git(root, ["update-index", "--index-version", "2"]);
      expect([hashBytes, stored(), read()]).toEqual([
        hashBytes,
        { intents: [["README.md", false]], version: 2 },
        [["README.md", false]],
      ]);
    }
  });

  test("a sparse index lists its sparse directories as stored", () => {
    const { root } = repository();
    writeFixture(root, "docs/guide.md", "guide\n");
    writeFixture(root, "src/app.ts", "app\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-q", "-m", "Sources"]);
    git(root, ["sparse-checkout", "set", "--cone", "--sparse-index", "src"]);

    expect(asListed(root)).toEqual(listed(root, true));
    expect(asListed(root).some((entry) => entry.endsWith("\tdocs/"))).toBe(
      true
    );
  });

  test("a split index, a sparse directory present on disk, and forms this does not read are unreadable, never an error", () => {
    const split = repository().root;
    git(split, ["update-index", "--split-index"]);
    writeFixture(split, "new.txt", "new\n");
    git(split, ["add", "new.txt"]);
    expect(completeIndex(split)).toEqual({
      unreadable: expect.stringContaining("is a split index"),
    });

    const sparse = repository().root;
    writeFixture(sparse, "docs/guide.md", "guide\n");
    git(sparse, ["add", "."]);
    git(sparse, ["commit", "-q", "-m", "Docs"]);
    git(sparse, ["sparse-checkout", "set", "--cone", "--sparse-index", "src"]);
    writeFixture(sparse, "docs/guide.md", "guide\n");
    expect(completeIndex(sparse)).toEqual({
      unreadable: expect.stringContaining('"docs/" may be present on disk'),
    });

    const bytes = readFileSync(join(repository().root, ".git", "index"));
    const withVersion = Buffer.from(bytes);
    withVersion.writeUInt32BE(5, 4);
    expect(parseIndexFile(withVersion, 20)).toEqual({
      unreadable: "it is index version 5",
    });
    const end = bytes.length - 20;
    const required = Buffer.concat([
      bytes.subarray(0, end),
      Buffer.from("zzzz\0\0\0\0"),
      bytes.subarray(end),
    ]);
    expect(parseIndexFile(required, 20)).toEqual({
      unreadable: expect.stringContaining('the extension "zzzz"'),
    });
    const optional = Buffer.concat([
      bytes.subarray(0, end),
      Buffer.from("ZZZZ\0\0\0\x01!"),
      bytes.subarray(end),
    ]);
    expect(parseIndexFile(optional, 20)).toMatchObject({ sparse: false });
    const counted = Buffer.from(bytes);
    counted.writeUInt32BE(bytes.readUInt32BE(8) + 1, 8);
    for (const malformed of [counted, bytes.subarray(0, 40), Buffer.alloc(0)]) {
      expect(parseIndexFile(malformed, 20)).toEqual({
        unreadable: "it does not parse as an index Git wrote",
      });
    }
  });
});

describe("a whole-index listing lost or cut short", () => {
  // README.md, a.txt and z.txt: a listing cut after one entry still ends
  // with a NUL and parses, so only the index file's count and entries
  // catch it.
  const read = (lost: number, mode: FakeGitLoss) => {
    const { root } = repository();
    writeFixture(root, "a.txt", "a\n");
    writeFixture(root, "z.txt", "z\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-q", "-m", "Files"]);
    return runWithFakeGit(
      {
        body: `import { completeIndex } from ${JSON.stringify(libraryPath("git-complete.ts"))};
try {
  const index = completeIndex(${JSON.stringify(root)});
  console.log(JSON.stringify({ names: "entries" in index ? index.entries.map((entry) => entry.name) : index }));
} catch (error) {
  console.log(JSON.stringify({ refused: error.constructor.name }));
}
`,
        flag: "--stage -v -z",
        lost,
        mode,
      },
      (cleanup) => cleanups.push(cleanup)
    );
  };
  const whole = { names: ["README.md", "a.txt", "z.txt"] };
  const cuts: FakeGitLoss[] = ["empty", "nul:1", "nul:2", "bytes:30"];

  test("with every answer kept, the listing is whole (control)", () => {
    expect(read(0, "empty").reply).toEqual(whole);
  });

  test("a listing lost, cut at an entry's end or cut inside one once is asked again", () => {
    for (const mode of cuts) {
      expect([mode, read(1, mode)]).toEqual([
        mode,
        { remaining: 0, reply: whole },
      ]);
    }
  });

  test("a listing lost or cut twice is refused, never read as the whole index", () => {
    for (const mode of cuts) {
      expect([mode, read(40, mode).reply]).toEqual([
        mode,
        { refused: "LostGitAnswerError" },
      ]);
    }
  });
});

describe("an index entry Git is told not to compare with its file", () => {
  const FLAGS = ["--assume-unchanged", "--skip-worktree"] as const;
  const modeChange = (root: string) => {
    if (process.platform !== "win32") {
      chmodSync(join(root, "README.md"), 0o755);
    }
  };
  const flagged = (flag: string, change: (root: string) => void) => {
    const { root } = repository();
    if (process.platform === "win32" && change === modeChange) {
      // NTFS lacks an executable bit. Keep a real 100755 entry over
      // non-executable worktree bytes and require the mismatch to block.
      git(root, ["update-index", "--chmod=+x", "README.md"]);
      git(root, ["commit", "-qm", "Executable in index"]);
      expect(git(root, ["ls-files", "--stage", "README.md"])).toStartWith(
        "100755 "
      );
    }
    git(root, ["update-index", flag, "README.md"]);
    change(root);
    expect(
      spawnSync(["git", "-C", root, "status", "--porcelain"], {
        stdout: "pipe",
      }).stdout.toString()
    ).toBe("");
    return root;
  };

  test("an unchanged flagged file hides nothing (control)", () => {
    for (const flag of FLAGS) {
      const root = flagged(flag, () => undefined);
      expect([flag, hiddenIndexChange(root), checkoutIsClean(root)]).toEqual([
        flag,
        null,
        true,
      ]);
    }
  });

  test("a link Git does not see keeps the checkout unclean", () => {
    for (const flag of FLAGS) {
      const root = flagged(flag, (path) => {
        rmSync(join(path, "README.md"));
        symlinkSync("elsewhere", join(path, "README.md"));
      });
      expect([flag, hiddenIndexChange(root), checkoutIsClean(root)]).toEqual([
        flag,
        "README.md",
        false,
      ]);
    }
  });

  test("an edit, mode change or removal Git does not see keeps the checkout unclean", () => {
    const changes: [string, (root: string) => void][] = [
      ["edit", (root) => writeFixture(root, "README.md", "edited\n")],
      ["mode", modeChange],
      [
        "directory",
        (root) => {
          rmSync(join(root, "README.md"));
          writeFixture(root, "README.md/inside.txt", "inside\n");
        },
      ],
    ];
    for (const flag of FLAGS) {
      for (const [label, change] of changes) {
        const root = flagged(flag, change);
        expect([
          flag,
          label,
          hiddenIndexChange(root),
          checkoutIsClean(root),
        ]).toEqual([flag, label, "README.md", false]);
      }
    }
    // Only skip-worktree may stand for a path left out of the checkout.
    const removed = (flag: string) =>
      hiddenIndexChange(
        flagged(flag, (root) => rmSync(join(root, "README.md")))
      );
    expect(removed("--assume-unchanged")).toBe("README.md");
    expect(removed("--skip-worktree")).toBeNull();
  });

  test("the checkout is unclean outside listed paths too, whichever paths are listed", () => {
    for (const flag of FLAGS) {
      const root = flagged(flag, (path) =>
        writeFixture(path, "README.md", "edited\n")
      );
      writeFixture(root, "personal.txt", "kept\n");
      expect(checkoutIsCleanOutside(root, ["personal.txt"])).toBe(false);
      writeFixture(root, "README.md", "# Fixture\n");
      expect(checkoutIsCleanOutside(root, ["personal.txt"])).toBe(true);
    }
  });

  test("a file is compared as `git add` would filter it, and a link by its target", () => {
    const { root } = repository();
    writeFixture(root, ".gitattributes", "*.txt text eol=crlf\n");
    writeFixture(root, "notes.txt", "one\ntwo\n");
    symlinkSync("README.md", join(root, "link"));
    git(root, ["add", "."]);
    git(root, ["commit", "-q", "-m", "Filtered"]);
    rmSync(join(root, "notes.txt"));
    git(root, ["checkout", "--", "notes.txt"]);
    // Checked out with CRLF, stored with LF.
    expect(readFileSync(join(root, "notes.txt"), "utf8")).toBe(
      "one\r\ntwo\r\n"
    );
    git(root, ["update-index", "--assume-unchanged", "notes.txt", "link"]);
    expect(hiddenIndexChange(root)).toBeNull();

    writeFixture(root, "notes.txt", "one\r\nthree\r\n");
    expect(hiddenIndexChange(root)).toBe("notes.txt");
    writeFixture(root, "notes.txt", "one\r\ntwo\r\n");
    rmSync(join(root, "link"));
    symlinkSync("elsewhere", join(root, "link"));
    expect(hiddenIndexChange(root)).toBe("link");
  });

  test("a flagged name that is not UTF-8 is hashed at its exact bytes", () => {
    const { root } = repository();
    const name = Buffer.concat([Buffer.from("notes-"), Buffer.from([0x80])]);
    const path = Buffer.concat([Buffer.from(`${root}/`), name]);
    let unrepresentable = process.platform === "win32";
    if (!unrepresentable) {
      try {
        writeFileSync(path, "notes\n");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EILSEQ") {
          throw error;
        }
        unrepresentable = true;
      }
    }
    if (unrepresentable) {
      // APFS refuses invalid UTF-8 even when the Git index can hold it.
      // A lookalike file containing the right bytes must not prove a match.
      writeFixture(root, "notes-\uFFFD", "notes\n");
      writeFixture(root, ".git/info/exclude", "notes-*\n");
      const blob = gitWithInput(
        root,
        ["hash-object", "-w", "--stdin"],
        Buffer.from("notes\n")
      );
      gitWithInput(
        root,
        ["update-index", "-z", "--index-info"],
        Buffer.concat([
          Buffer.from(`100644 ${blob} 0\t`),
          name,
          Buffer.from([0]),
        ])
      );
      gitWithInput(
        root,
        ["update-index", "--assume-unchanged", "-z", "--stdin"],
        Buffer.concat([name, Buffer.from([0])])
      );
      const index = completeIndex(root);
      if ("unreadable" in index) {
        throw new Error("Fixture index must remain readable");
      }
      expect(
        index.entries.find((entry) => entry.assumeUnchanged)?.storedName
      ).toEqual(name);
      expect(hiddenIndexChange(root)).toBe("notes-\uFFFD");
      expect(checkoutIsClean(root)).toBe(false);
      return;
    }
    for (const flag of ["--add", "--assume-unchanged"]) {
      gitWithInput(
        root,
        ["update-index", flag, "-z", "--stdin"],
        Buffer.concat([name, Buffer.from([0])])
      );
    }
    expect(hiddenIndexChange(root)).toBeNull();

    writeFileSync(path, "edited\n");
    expect(hiddenIndexChange(root)).toBe("notes-\uFFFD");
  });

  test("a flagged path under a symbolic link is not proven, since only lstat's absence is absence", () => {
    const { base, root } = repository();
    writeFixture(root, "docs/guide.md", "guide\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-q", "-m", "Docs"]);
    git(root, ["update-index", "--skip-worktree", "docs/guide.md"]);
    rmSync(join(root, "docs"), { recursive: true });
    expect(hiddenIndexChange(root)).toBeNull();
    mkdirSync(join(base, "elsewhere"));
    writeFileSync(join(base, "elsewhere", "guide.md"), "guide\n");
    symlinkSync(join(base, "elsewhere"), join(root, "docs"));
    expect(hiddenIndexChange(root)).toBe("docs/guide.md");
  });

  test("a sparse checkout's absent paths and unchanged files back on disk hide nothing", () => {
    for (const sparseIndex of [false, true]) {
      const { root } = repository();
      writeFixture(root, "docs/guide.md", "guide\n");
      writeFixture(root, "src/app.ts", "app\n");
      git(root, ["add", "."]);
      git(root, ["commit", "-q", "-m", "Sources"]);
      git(root, [
        "sparse-checkout",
        "set",
        "--cone",
        sparseIndex ? "--sparse-index" : "--no-sparse-index",
        "src",
      ]);
      expect([
        sparseIndex,
        hiddenIndexChange(root),
        checkoutIsClean(root),
      ]).toEqual([sparseIndex, null, true]);
    }
    // A full index keeps each left-out file's own entry.
    const { root } = repository();
    writeFixture(root, "docs/guide.md", "guide\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-q", "-m", "Docs"]);
    git(root, ["sparse-checkout", "set", "--cone", "--no-sparse-index", "src"]);
    writeFixture(root, "docs/guide.md", "guide\n");
    expect([hiddenIndexChange(root), checkoutIsClean(root)]).toEqual([
      null,
      true,
    ]);
    writeFixture(root, "docs/guide.md", "changed\n");
    expect(checkoutIsClean(root)).toBe(false);
  });
});

// Git's status, by bytes, which is empty while an index entry hides its file.
const statusOf = (root: string): string =>
  spawnSync(
    [
      "git",
      "-C",
      root,
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
    ],
    { stdout: "pipe" }
  ).stdout.toString();

describe("an intent-to-add entry Git is told not to compare with its file", () => {
  // `add --intent-to-add` records a path with the empty blob as a
  // placeholder, and an empty file hashes to it. Marked, the entry hides
  // the file, which the target never got, from status, diff and their exit
  // codes, so no bytes or absence can prove it shipped.
  const MARKS: readonly (readonly string[])[] = [
    ["--assume-unchanged"],
    ["--skip-worktree"],
    // One mark per call: update-index applies only the first it is given.
    ["--assume-unchanged", "--skip-worktree"],
  ];
  const KINDS: [string, (root: string) => void][] = [
    ["empty file", (root) => writeFixture(root, "added.txt", "")],
    [
      "empty executable",
      (root) => {
        writeFixture(root, "added.txt", "");
        chmodSync(join(root, "added.txt"), 0o755);
      },
    ],
    // Its placeholder is never a target's bytes, so this was never proven.
    ["link", (root) => symlinkSync("README.md", join(root, "added.txt"))],
  ];
  const intended = (
    marks: readonly string[],
    make: (root: string) => void
  ): string => {
    const { root } = repository();
    make(root);
    git(root, ["add", "--intent-to-add", "added.txt"]);
    for (const mark of marks) {
      git(root, ["update-index", mark, "added.txt"]);
    }
    return root;
  };
  // What each proof answers, with an untracked file beside it that the
  // last two exclude, one of them with the marked path too.
  const proofs = (root: string) => {
    const hidden = hiddenIndexChange(root);
    const clean = checkoutIsClean(root);
    writeFixture(root, "personal.txt", "kept\n");
    return [
      hidden,
      clean,
      checkoutIsCleanOutside(root, ["personal.txt"]),
      checkoutIsCleanOutside(root, ["added.txt", "personal.txt"]),
    ];
  };
  const UNPROVEN = ["added.txt", false, false, false];

  test("an unmarked intent-to-add file is a change status and diff see (control)", () => {
    const root = intended([], (path) => writeFixture(path, "added.txt", ""));
    expect(statusOf(root)).toBe(" A added.txt\0");
    expect(proofs(root)).toEqual([null, false, false, true]);
  });

  test("a marked one is never proven clean, whatever it holds or is excluded", () => {
    for (const marks of MARKS) {
      for (const [kind, make] of KINDS) {
        const root = intended(marks, make);
        expect([marks, kind, statusOf(root), ...proofs(root)]).toEqual([
          marks,
          kind,
          "",
          ...UNPROVEN,
        ]);
      }
    }
  });

  test("an absent skip-worktree one is not a path a sparse checkout left out", () => {
    for (const marks of MARKS.filter((item) =>
      item.includes("--skip-worktree")
    )) {
      const root = intended(marks, (path) =>
        writeFixture(path, "added.txt", "")
      );
      rmSync(join(root, "added.txt"));
      expect([marks, statusOf(root), ...proofs(root)]).toEqual([
        marks,
        "",
        ...UNPROVEN,
      ]);
    }
  });
});

// Each entry named `name` in a version 2 SHA-1 index marked assume-unchanged,
// as `update-index` never marks an unmerged entry, with the checksum
// renewed. Such an entry is 62 bytes before its name, then padded with NULs
// to a multiple of eight.
const markUnmerged = (root: string, name: string): void => {
  const path = join(root, ".git", "index");
  const bytes = readFileSync(path);
  expect(bytes.readUInt32BE(4)).toBe(2);
  let at = 12;
  for (let entry = 0; entry < bytes.readUInt32BE(8); entry += 1) {
    const flags = bytes.readUInt16BE(at + 60);
    const length = flags % 0x10_00;
    if (bytes.subarray(at + 62, at + 62 + length).toString() === name) {
      bytes.writeUInt16BE(flags + 0x80_00, at + 60);
    }
    at += Math.floor((62 + length + 8) / 8) * 8;
  }
  const end = bytes.length - 20;
  createHash("sha1").update(bytes.subarray(0, end)).digest().copy(bytes, end);
  writeFileSync(path, bytes);
};

describe("other marked entries keep the meaning Git gives them", () => {
  test("a marked unmerged entry, a present gitlink and a present sparse directory are never proven", () => {
    const unmerged = repository().root;
    const blob = gitWithInput(
      unmerged,
      ["hash-object", "-w", "--stdin"],
      Buffer.from("z\n")
    );
    writeFixture(unmerged, "z.txt", "z\n");
    gitWithInput(
      unmerged,
      ["update-index", "--add", "--index-info"],
      Buffer.from(`100644 ${blob} 1\tz.txt\n100644 ${blob} 2\tz.txt\n`)
    );
    git(unmerged, ["update-index", "--index-version", "2"]);
    markUnmerged(unmerged, "z.txt");
    expect(listed(unmerged).map((entry) => entry.slice(0, 2))).toEqual([
      "H ",
      "m ",
      "m ",
    ]);
    expect([hiddenIndexChange(unmerged), checkoutIsClean(unmerged)]).toEqual([
      "z.txt",
      false,
    ]);

    for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
      const { root } = repository();
      const head = git(root, ["rev-parse", "HEAD"]);
      git(root, [
        "update-index",
        "--add",
        "--cacheinfo",
        `160000,${head},module`,
      ]);
      git(root, ["commit", "-q", "-m", "Module"]);
      mkdirSync(join(root, "module"));
      git(root, ["update-index", flag, "module"]);
      expect([flag, hiddenIndexChange(root), checkoutIsClean(root)]).toEqual([
        flag,
        "module",
        false,
      ]);
    }

    // Status and diff store the index Git expands a sparse directory
    // present on disk into, so each proof reads a fresh checkout.
    const sparse = (present: boolean): string => {
      const { root } = repository();
      writeFixture(root, "docs/guide.md", "guide\n");
      git(root, ["add", "."]);
      git(root, ["commit", "-q", "-m", "Docs"]);
      git(root, ["sparse-checkout", "set", "--cone", "--sparse-index", "src"]);
      if (present) {
        writeFixture(root, "docs/guide.md", "guide\n");
      }
      return root;
    };
    expect([
      hiddenIndexChange(sparse(false)),
      checkoutIsClean(sparse(false)),
    ]).toEqual([null, true]);
    expect([
      hiddenIndexChange(sparse(true)),
      checkoutIsCleanOutside(sparse(true), ["docs"]),
    ]).toEqual([
      expect.stringContaining('"docs/" may be present on disk'),
      false,
    ]);
  });
});

describe("a name that starts with U+FEFF", () => {
  // Decoded on its own, a name would lose a leading U+FEFF that its listing
  // keeps after the entry's header. file.txt, beside it, holds the same
  // bytes, so a proof that dropped the character would read the wrong file.
  const NAME = "\uFEFFfile.txt";
  const committed = (): string => {
    const { root } = repository();
    writeFixture(root, NAME, "file\n");
    writeFixture(root, "file.txt", "file\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-q", "-m", "Names"]);
    return root;
  };

  test("reads whole at its exact bytes in a clean checkout", () => {
    const root = committed();
    const index = completeIndex(root);
    expect(
      "entries" in index
        ? index.entries.map((entry) => [entry.name, entry.storedName])
        : index
    ).toEqual([
      ["README.md", Buffer.from("README.md")],
      ["file.txt", Buffer.from("file.txt")],
      [NAME, Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from("file.txt")])],
    ]);
    expect(asListed(root)).toEqual(listed(root));
    writeFixture(root, "personal.txt", "kept\n");
    expect([
      hiddenIndexChange(root),
      checkoutIsCleanOutside(root, ["personal.txt"]),
    ]).toEqual([null, true]);
    rmSync(join(root, "personal.txt"));
    expect(checkoutIsClean(root)).toBe(true);
  });

  test("a marked one is audited at its own path, unchanged and edited", () => {
    for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
      const root = committed();
      git(root, ["update-index", flag, NAME]);
      expect([flag, hiddenIndexChange(root), checkoutIsClean(root)]).toEqual([
        flag,
        null,
        true,
      ]);

      writeFixture(root, NAME, "edited\n");
      expect(statusOf(root)).toBe("");
      expect([
        flag,
        hiddenIndexChange(root),
        checkoutIsClean(root),
        checkoutIsCleanOutside(root, [NAME]),
      ]).toEqual([flag, NAME, false, false]);
    }
  });
});
