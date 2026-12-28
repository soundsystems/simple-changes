import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  afterClosure,
  type CleanupHost,
  executeBatch,
  keptFor,
  offerBatch,
  previewBatch,
  reconcileBatch,
} from "../../../skills/simple-changes/scripts/lib/cleanup-batch.ts";
import {
  claimWorktree,
  releaseWorktreeClaim,
} from "../../../skills/simple-changes/scripts/lib/worktree-coordination.ts";
import { createTestRepository, git, type TestRepository } from "./helpers.ts";

const fixtures: TestRepository[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    f.cleanup();
  }
});
const setup = (names = ["topic"]) => {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  const { root, base } = fixture;
  git(root, ["config", "--local", "core.fsmonitor", "false"]);
  const paths = names.map((name) => {
    const path = join(base, name);
    git(root, ["worktree", "add", "-b", name, path]);
    const claim = claimWorktree(root, "fixture", path, "manual");
    releaseWorktreeClaim(root, "fixture", claim.claimId);
    return path;
  });
  const head = git(root, ["rev-parse", "HEAD"]);
  const scope = {
    head,
    repository: "fixture/test",
    run: "review",
    target: head,
  };
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const host: CleanupHost = {
    actor: "owner",
    answer: (text) => sign(null, Buffer.from(text), privateKey),
    enabled: () => true,
    exclusive: (_root, work) => work(),
    freshTarget: () => git(root, ["rev-parse", "main"]),
    key: publicKey,
    observe: () => ({ ...scope }),
    permits: () => true,
    repositoryAt: () => scope.repository,
    role: "owner",
    session: "test",
  };
  const preview = (drop = false) =>
    previewBatch(root, host, scope, "refs/heads/main", paths, drop);
  return { host, paths, preview, root, scope };
};
for (const drop of [false, true]) {
  test(`exact disposal and separate local branch preference ${String(drop)}`, () => {
    const { root, host, scope, paths, preview } = setup();
    const value = preview(drop);
    expect(value.manifest.items).toHaveLength(1);
    expect(
      offerBatch(
        () => value,
        null,
        () => true,
        1
      )
    ).toEqual(value);
    expect(existsSync(paths[0] ?? "")).toBe(true);
    executeBatch(root, host, scope, value);
    const [status] = reconcileBatch(root, value);
    expect(status?.checkoutAbsent).toBe(true);
    expect(status?.branch).toBe(drop ? "" : scope.head);
    expect(() => executeBatch(root, host, scope, value)).toThrow();
  }, 60_000);
}
test("new file, moved tip, claim and editor after approval are all skipped", () => {
  const { root, host, scope, paths, preview } = setup([
    "added",
    "moved",
    "active",
    "editing",
  ]);
  const value = preview(true);
  const { answer } = host;
  const changed = {
    ...host,
    answer: (text: string) => {
      writeFileSync(join(paths[0] ?? "", "unique"), "only here");
      git(paths[1] ?? "", ["commit", "--allow-empty", "-m", "new"]);
      claimWorktree(root, "new-owner", paths[2] ?? "", "manual");
      host.permits = (path) => path !== paths[3];
      return answer(text);
    },
    permits: (path: string, branch: string, drop: boolean) =>
      host.permits(path, branch, drop),
  };
  expect(executeBatch(root, changed, scope, value)).toEqual(
    new Array(4).fill("skipped")
  );
  expect(paths.every((p) => existsSync(p))).toBe(true);
}, 90_000);
test("partial completion remains observable without replay", () => {
  const { root, host, scope, paths, preview } = setup(["alpha", "beta"]);
  const value = preview();
  let signed = false;
  const interrupted = {
    ...host,
    answer: (text: string) => {
      signed = true;
      return host.answer(text);
    },
    permits: (path: string) => {
      if (signed && path === paths[1]) {
        throw new Error("interrupted");
      }
      return true;
    },
  };
  expect(() => executeBatch(root, interrupted, scope, value)).toThrow(
    "interrupted"
  );
  const torn = join(
    root,
    ".git",
    "simple-changes",
    "cleanup",
    value.digest,
    "1",
    "1-result.json"
  );
  writeFileSync(torn, '"remov', { flag: "wx" });
  expect(reconcileBatch(root, value).map((row) => row.receipt)).toEqual([
    "removed-branch-retained",
    "unresolved",
  ]);
  expect(() => executeBatch(root, host, scope, value)).toThrow();
  expect(existsSync(paths[1] ?? "")).toBe(true);
}, 60_000);
test("ignored content, private refs, locked and unmerged worktrees stay", () => {
  const { paths, preview, root, scope, host } = setup([
    "ignore",
    "private",
    "lock",
    "unmerged",
  ]);
  writeFileSync(join(root, ".git", "info", "exclude"), "hidden\n");
  writeFileSync(join(paths[0] ?? "", "hidden"), "hidden");
  git(paths[1] ?? "", ["update-ref", "refs/worktree/save", "HEAD"]);
  git(root, ["worktree", "lock", paths[2] ?? ""]);
  git(paths[3] ?? "", ["commit", "--allow-empty", "-m", "unique"]);
  const claim = claimWorktree(root, "next", paths[3] ?? "", "manual");
  releaseWorktreeClaim(root, "next", claim.claimId);
  const ignored: string[] = [];
  const unmerged: string[] = [];
  for (const item of keptFor(
    previewBatch(root, host, scope, "refs/heads/main", paths)
  )) {
    ignored.push(...item.ignored);
    unmerged.push(...item.unmerged);
  }
  expect(ignored).toContain("hidden");
  expect(unmerged).toContain(git(paths[3] ?? "", ["rev-parse", "HEAD"]));
  expect(preview().manifest.items).toHaveLength(0);
}, 60_000);
test("preserves unique recovery commits after a branch returns to main", () => {
  const { paths, preview, root, scope } = setup(["reset-topic"]);
  const [path = ""] = paths;
  git(path, ["commit", "--allow-empty", "-m", "recover me"]);
  git(path, ["reset", "--soft", scope.target]);
  const next = claimWorktree(root, "after-reset", path, "manual");
  releaseWorktreeClaim(root, "after-reset", next.claimId);
  expect(preview().manifest.items).toHaveLength(0);
  expect(existsSync(path)).toBe(true);
}, 60_000);
test("close observer persists only a shown review and never removes", () => {
  const { paths, preview } = setup();
  let last: ReturnType<typeof preview> | null = null;
  const observer = {
    closed: () => true,
    lastShown: () => last,
    preview,
    saveShown: (value: ReturnType<typeof preview>) => {
      last = value;
      return true;
    },
    show: () => true,
    threshold: 1,
  };
  expect(afterClosure({ ...observer, show: () => false })).toBe("idle");
  expect(last).toBeNull();
  expect(afterClosure(observer)).toBe("shown");
  expect(afterClosure(observer)).toBe("idle");
  expect(existsSync(paths[0] ?? "")).toBe(true);
}, 60_000);
test("inherited repository selection cannot redirect cleanup or receipts", () => {
  const { root, host, scope, preview } = setup();
  const foreign = createTestRepository();
  fixtures.push(foreign);
  const value = preview(true);
  git(foreign.root, ["branch", "topic"]);
  const saved = process.env.GIT_DIR;
  try {
    process.env.GIT_DIR = join(foreign.root, ".git");
    executeBatch(root, host, scope, value);
  } finally {
    if (saved === undefined) {
      Reflect.deleteProperty(process.env, "GIT_DIR");
    } else {
      process.env.GIT_DIR = saved;
    }
  }
  expect(git(foreign.root, ["rev-parse", "topic"])).toBe(
    git(foreign.root, ["rev-parse", "HEAD"])
  );
  expect(existsSync(join(foreign.root, ".git", "simple-changes"))).toBe(false);
}, 60_000);
test("credentials never reach a cleanup prompt", () => {
  const { root, host, scope, preview } = setup();
  let prompted = false;
  const unsafe = {
    ...host,
    answer: () => {
      prompted = true;
      return Buffer.alloc(0);
    },
    session: ["xoxb", "abcdefgh"].join("-"),
  };
  expect(() => executeBatch(root, unsafe, scope, preview())).toThrow(
    "Unsafe cleanup"
  );
  expect(prompted).toBe(false);
}, 60_000);
test("ten may reach the prompt but eleven cannot start a journal", () => {
  const { root, host, scope, paths, preview } = setup(
    Array.from({ length: 11 }, (_, i) => `topic-${String(i)}`)
  );
  const full = preview();
  expect(full.manifest.items).toHaveLength(11);
  let prompts = 0;
  const decline = {
    ...host,
    answer: () => {
      prompts += 1;
      return Buffer.alloc(0);
    },
  };
  expect(() => executeBatch(root, decline, scope, full)).toThrow("at most ten");
  expect(prompts).toBe(0);
  const ten = previewBatch(
    root,
    host,
    scope,
    "refs/heads/main",
    paths.slice(0, 10)
  );
  expect(() => executeBatch(root, decline, scope, ten)).toThrow(
    "Native decision"
  );
  expect(prompts).toBe(1);
  expect(existsSync(join(root, ".git", "simple-changes", "cleanup"))).toBe(
    false
  );
}, 180_000);
test("sensitive paths are withheld before display or save", () => {
  const { root, scope, host, preview, paths } = setup();
  const fake = ["xoxb", "abcdefgh"].join("-");
  let shown = false;
  const show = () => {
    shown = true;
    return true;
  };
  expect(() =>
    previewBatch(
      root,
      host,
      scope,
      "refs/heads/main",
      [join(root, fake)],
      false
    )
  ).toThrow("withheld");
  const value = preview();
  expect(
    afterClosure({
      closed: () => true,
      lastShown: () => null,
      preview: () => ({
        ...value,
        manifest: { ...value.manifest, repository: fake },
      }),
      saveShown: show,
      show,
      threshold: 1,
    })
  ).toBe("idle");
  expect(shown).toBe(false);
  expect(existsSync(paths[0] ?? "")).toBe(true);
}, 60_000);

test("fresh approval works after all items were skipped, preserving the prior attempt", () => {
  const { root, host, preview, scope } = setup();
  const first = preview();
  let editing = false;
  const blocked = {
    ...host,
    answer: (text: string) => {
      editing = true;
      return host.answer(text);
    },
    permits: () => !editing,
  };
  expect(executeBatch(root, blocked, scope, first)).toEqual(["skipped"]);
  expect(reconcileBatch(root, first)[0]?.attempt).toBe(1);
  const fresh = preview();
  expect(fresh.digest).toBe(first.digest);
  expect(executeBatch(root, host, scope, fresh)).toEqual([
    "removed-branch-retained",
  ]);
  expect(reconcileBatch(root, fresh)[0]?.attempt).toBe(2);
  expect(
    existsSync(
      join(
        root,
        ".git",
        "simple-changes",
        "cleanup",
        first.digest,
        "1",
        "0-result.json"
      )
    )
  ).toBe(true);
}, 60_000);
test("kept evidence reaches only a due display and stays outside approval", () => {
  const { paths, preview } = setup(["ready", "dirty"]);
  writeFileSync(join(paths[1] ?? "", "dirty"), "new");
  const shown: string[] = [];
  const show = (
    _review: ReturnType<typeof preview>,
    kept: ReturnType<typeof keptFor>
  ) => {
    shown.push(...kept.map((item) => item.path));
    return true;
  };
  expect(offerBatch(preview, null, show, 2)).toBeNull();
  expect(shown).toEqual([]);
  const last = offerBatch(preview, null, show, 1);
  expect(shown).toEqual([paths[1] ?? ""]);
  expect(JSON.stringify(last)).not.toContain(paths[1] ?? "");
  expect(offerBatch(preview, last, show, 1)).toBe(last);
  expect(shown).toHaveLength(1);
}, 60_000);

test("a reservation in another checkout keeps the approved local branch", () => {
  const { root, preview, paths, host, scope } = setup();
  const value = preview(true);
  const reserved = join(root, ".git", "BISECT_START");
  const changed = {
    ...host,
    answer: (text: string) => {
      writeFileSync(reserved, "topic\n");
      return host.answer(text);
    },
  };
  expect(executeBatch(root, changed, scope, value)).toEqual(["skipped"]);
  expect(preview(true).manifest.items).toHaveLength(0);
  expect(existsSync(paths[0] ?? "")).toBe(true);
  expect(git(root, ["rev-parse", "refs/heads/topic"])).toBe(scope.head);
}, 60_000);
test("a descendant branch is not the removed branch during reconciliation", () => {
  const { root, preview, host, scope } = setup();
  const value = preview(true);
  executeBatch(root, host, scope, value);
  git(root, ["branch", "topic/child"]);
  expect(reconcileBatch(root, value)[0]?.branch).toBe("");
}, 60_000);

test("revocation during the post-removal scan prevents branch deletion", () => {
  const { root, host, scope, preview, paths } = setup();
  const value = preview(true);
  let active = true;
  const revoked = {
    ...host,
    enabled: () => active,
    freshTarget: (cwd: string, ref: string) => {
      if (!existsSync(paths[0] ?? "")) {
        active = false;
      }
      return host.freshTarget(cwd, ref);
    },
  };
  expect(() => executeBatch(root, revoked, scope, value)).toThrow("revoked");
  expect(git(root, ["rev-parse", "refs/heads/topic"])).toBe(scope.head);
  expect(reconcileBatch(root, value)[0]?.receipt).toBe("unresolved");
}, 60_000);
