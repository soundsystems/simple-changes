import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  cleanupReview,
  cleanupReviewDue,
  type ReviewCheckout,
} from "./cleanup-review.ts";
import {
  checkoutIsClean,
  completeIndex,
  outsideIndexHold,
} from "./git-complete.ts";
import { ensureStateDirectory } from "./git-location.ts";
import { sha256Json } from "./hash.ts";
import { captureInventory, repositoryDirectories } from "./inventory.ts";
import { checkoutsHoldingBranches, readRef } from "./local-target-sync.ts";
import { loopLeasePath } from "./loop-lease-core.ts";
import { provenCheckoutAbsent } from "./managed-worktrees.ts";
import {
  type NativeChannel,
  type RunScope,
  sensitive,
  withNativeDecision,
} from "./native-evidence.ts";
import { runGit } from "./process.ts";
import { withReadOnlyGit } from "./read-only-git.ts";
import { readShipHoldDocument } from "./ship-holds.ts";
import {
  readCoordinationDocumentFromCommonDirectory,
  withGitCoordinationLocks,
} from "./worktree-coordination.ts";

type Review = ReturnType<typeof cleanupReview>;
export interface CleanupHost extends NativeChannel {
  enabled: () => boolean;
  // Must fence all editors, writers, branch consumers and external controllers.
  exclusive: <T>(root: string, work: () => T) => T;
  freshTarget: (root: string, ref: string) => string;
  permits: (path: string, branch: string, deleteBranch: boolean) => boolean;
}
const identity = (path: string) => {
  const stat = lstatSync(path, { bigint: true });
  if (
    !stat.isDirectory() ||
    stat.ino === 0n ||
    realpathSync(path) !== resolve(path)
  ) {
    throw new Error("Ambiguous checkout identity");
  }
  return [path, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)];
};
const git = (cwd: string, ...args: string[]) =>
  runGit(cwd, args).stdout.trimEnd();
const inventory = (
  root: string,
  host: CleanupHost,
  scope: RunScope,
  ref: string,
  removedBranch?: string
) => {
  if (
    !ref.startsWith("refs/heads/") ||
    host.repositoryAt(root) !== scope.repository ||
    host.freshTarget(root, ref) !== scope.target ||
    sha256Json(host.observe()) !== sha256Json(scope) ||
    git(root, "rev-parse", "--verify", ref) !== scope.target
  ) {
    throw new Error("Fresh target required");
  }
  const inv = captureInventory(root, { skipWorktreeStatus: true });
  const {
    commonGitDirectory: common,
    primaryCheckout,
    headSha,
    branch,
  } = inv.repository;
  if (
    primaryCheckout !== root ||
    headSha !== scope.head ||
    `refs/heads/${branch}` !== ref ||
    !provenCheckoutAbsent(loopLeasePath(common)) ||
    readShipHoldDocument(common).holds.some((h) => h.state === "active")
  ) {
    throw new Error("Primary checkout unavailable");
  }
  const { claims } = readCoordinationDocumentFromCommonDirectory(common);
  const reservations = checkoutsHoldingBranches(
    root,
    common,
    removedBranch
      ? [removedBranch]
      : inv.worktrees.flatMap((row) => (row.branch ? [row.branch] : []))
  );
  return { claims, common, host, inv, ref, reservations, root, scope };
};
type Context = ReturnType<typeof inventory>;
const adminEntries = new Set([
  "HEAD",
  "index",
  "commondir",
  "gitdir",
  "ORIG_HEAD",
  "logs",
  "refs",
]);
const emptyRefs = (dir: string): boolean =>
  provenCheckoutAbsent(dir) ||
  (lstatSync(dir).isDirectory() &&
    readdirSync(dir).every((name) => emptyRefs(join(dir, name))));
const adminSafe = (dir: string) => {
  if (
    !(
      readdirSync(dir).every(
        (name) =>
          adminEntries.has(name) && !lstatSync(join(dir, name)).isSymbolicLink()
      ) && emptyRefs(join(dir, "refs"))
    )
  ) {
    return false;
  }
  const logs = join(dir, "logs");
  return (
    provenCheckoutAbsent(logs) ||
    readdirSync(logs).every(
      (name) => name === "HEAD" && lstatSync(join(logs, name)).isFile()
    )
  );
};
const size = (path: string, tracked: Set<string>): number | null => {
  let total = 0;
  for (const entry of readdirSync(path, {
    encoding: "utf8",
    recursive: true,
  })) {
    const abs = join(path, entry);
    const stat = lstatSync(abs);
    if (stat.isDirectory()) {
      if (!readdirSync(abs).length) {
        return null;
      }
      continue;
    }
    if (!(stat.isFile() && (entry === ".git" || tracked.delete(abs)))) {
      return null;
    }
    total += stat.size;
  }
  return tracked.size ? null : total;
};
const eligible = (
  ctx: Context,
  path: string,
  drop: boolean
): ReviewCheckout | null => {
  const { common, claims, inv, host, scope, root, ref } = ctx;
  const matches = inv.worktrees.filter((w) => w.path === path);
  const [row] = matches;
  if (
    matches.length !== 1 ||
    !row ||
    row.isPrimary ||
    row.isCurrent ||
    row.locked ||
    row.prunable ||
    row.bare ||
    row.detached ||
    !row.branch ||
    !row.headSha
  ) {
    return null;
  }
  const holders = ctx.reservations.get(row.branch);
  if (
    holders?.length !== 1 ||
    holders[0]?.by !== null ||
    holders[0].checkout !== path
  ) {
    return null;
  }
  const branch = `refs/heads/${row.branch}`;
  const head = row.headSha;
  const related = claims.filter(
    (c) => c.path === path || c.branch === row.branch
  );
  const claim = related.at(-1);
  if (
    branch === ref ||
    related.some((c) => c.state !== "released") ||
    !claim ||
    claim.path !== path ||
    claim.branch !== row.branch ||
    claim.headSha !== head ||
    host.permits(path, branch, drop) !== true ||
    inv.worktrees.filter((w) => w.branch === row.branch).length !== 1
  ) {
    return null;
  }
  const dirs = repositoryDirectories(path, path);
  const admin = dirs.gitDirectory;
  if (
    dirs.commonGitDirectory !== common ||
    dirname(admin) !== join(common, "worktrees") ||
    !adminSafe(admin) ||
    !recoverySafe(root, admin, scope.target) ||
    (drop && !safeLog(root, join(common, "logs", branch), scope.target)) ||
    git(path, "symbolic-ref", "HEAD") !== branch ||
    git(root, "rev-parse", "--verify", branch) !== head ||
    git(path, "rev-parse", "HEAD") !== head
  ) {
    return null;
  }
  const ancestor = runGit(
    root,
    ["--no-replace-objects", "merge-base", "--is-ancestor", head, scope.target],
    true
  );
  if (ancestor.exitCode === 1) {
    return null;
  }
  if (ancestor.exitCode !== 0 || ancestor.timedOut || ancestor.stderr) {
    throw new Error("Uncertain ancestry");
  }
  const index = completeIndex(path);
  if (
    "unreadable" in index ||
    index.entries.some(
      (e) =>
        e.stage !== 0 ||
        e.intentToAdd ||
        e.assumeUnchanged ||
        e.skipWorktree ||
        e.mode === "160000" ||
        e.name === ".gitmodules" ||
        !e.storedName.equals(Buffer.from(e.name))
    ) ||
    outsideIndexHold(path) !== null ||
    !checkoutIsClean(path)
  ) {
    return null;
  }
  const directoryBytes = size(
    path,
    new Set(index.entries.map((e) => join(path, e.name)))
  );
  if (directoryBytes === null) {
    return null;
  }
  const registration = sha256Json([
    identity(common),
    identity(root),
    identity(path),
    identity(admin),
    claim.claimId,
    readFileSync(join(admin, "gitdir"), "utf8"),
  ]);
  return { branch, directoryBytes, head, path, registration };
};
const screened = <T>(value: T): T => {
  if (sensitive(JSON.stringify(value))) {
    throw new Error("Sensitive cleanup evidence withheld");
  }
  return value;
};
// Kept paths are evidence for the display, never part of an approval.
const keptEvidence = new WeakMap<Review, readonly KeptCheckout[]>();
export const keptFor = (review: Review) => keptEvidence.get(review) ?? [];
export const previewBatch = (
  root: string,
  host: CleanupHost,
  scope: RunScope,
  ref: string,
  paths: readonly string[],
  drop = false
) =>
  withReadOnlyGit(() => {
    const ctx = inventory(root, host, scope, ref);
    const kept: KeptCheckout[] = [];
    const result = screened(
      cleanupReview(
        {
          repository: scope.repository,
          targetHead: scope.target,
          targetRef: ref,
        },
        paths.flatMap((path) => {
          const row = eligible(ctx, path, drop);
          if (!row) {
            kept.push(screened(reportKept(ctx, path)));
          }
          return row ?? [];
        }),
        drop
      )
    );
    keptEvidence.set(result, Object.freeze(kept));
    return result;
  }, true);
export const offerBatch = (
  preview: () => Review,
  last: Review | null,
  display: (value: Review, kept: readonly KeptCheckout[]) => boolean,
  threshold: number | false = 10
) => {
  try {
    if (threshold === false) {
      return last;
    }
    const next = screened(preview());
    return cleanupReviewDue(next, last, threshold) &&
      display(next, keptFor(next)) === true
      ? next
      : last;
  } catch {
    return last;
  }
};

const record = (dir: string, name: string, entry: unknown) => {
  const fd = openSync(join(dir, `${name}.json`), "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(entry));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (process.platform !== "win32") {
    const parent = openSync(dir, "r");
    try {
      fsyncSync(parent);
    } finally {
      closeSync(parent);
    }
  }
};
const journal = (common: string, digest: string) =>
  join(common, "simple-changes", "cleanup", digest);
// A fresh decision can follow a completed all-skipped attempt. Incomplete
// or ambiguous receipts stay read-only, even when a preview is identical.
const attempts = (parent: string) => {
  const entries = readdirSync(parent, { withFileTypes: true });
  const names = new Set(
    entries
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => entry.name)
  );
  if (entries.some((_, index) => !names.has(String(index + 1)))) {
    throw new Error("Ambiguous cleanup journal");
  }
  return entries.length;
};
const openAttempt = (common: string, review: Review) => {
  const parent = ensureStateDirectory(common, journal(common, review.digest));
  const count = attempts(parent);
  if (count) {
    const prior = join(parent, String(count));
    const begin = JSON.parse(readFileSync(join(prior, "begin.json"), "utf8"));
    if (
      sha256Json(begin.exact) !== sha256Json(review) ||
      review.manifest.items.some((_, i) => {
        const file = join(prior, `${i}-result.json`);
        return (
          provenCheckoutAbsent(file) ||
          JSON.parse(readFileSync(file, "utf8")) !== "skipped"
        );
      })
    ) {
      throw new Error("Reconcile the previous cleanup before another attempt");
    }
  }
  return ensureStateDirectory(common, join(parent, String(count + 1)));
};
const removed = (ctx: Context, item: ReviewCheckout) =>
  provenCheckoutAbsent(item.path) &&
  ctx.inv.worktrees.every(
    (row) =>
      row.path !== item.path && `refs/heads/${row.branch}` !== item.branch
  );
const executeBound = (
  root: string,
  host: CleanupHost,
  input: RunScope,
  preview: Review
) => {
  const scope = Object.freeze({ ...input });
  const { targetRef: ref, items, includeLocalBranch: drop } = preview.manifest;
  if (items.length > 10) {
    throw new Error("Select at most ten items and review again");
  }
  const { actor, session } = host;
  if (sensitive(JSON.stringify([actor, session, scope, preview]))) {
    throw new Error("Unsafe cleanup identifiers");
  }
  const exact = previewBatch(
    root,
    host,
    scope,
    ref,
    items.map((i) => i.path),
    drop
  );
  if (
    !items.length ||
    exact.digest !== preview.digest ||
    sha256Json(preview.manifest) !== exact.digest ||
    host.enabled() !== true ||
    process.env.SIMPLE_CHANGES_HOST_RESTRICTION !== undefined
  ) {
    throw new Error("New review required");
  }
  if (sensitive(JSON.stringify(exact))) {
    throw new Error("Unsafe cleanup request");
  }
  const { commonGitDirectory: common } = repositoryDirectories(root, root);
  const location = sha256Json([identity(root), identity(common)]);
  const deadline = performance.now() + 60_000;
  const check = () => {
    if (
      actor !== host.actor ||
      session !== host.session ||
      location !==
        sha256Json([
          identity(root),
          identity(repositoryDirectories(root, root).commonGitDirectory),
        ]) ||
      host.enabled() !== true ||
      performance.now() > deadline ||
      process.env.SIMPLE_CHANGES_HOST_RESTRICTION !== undefined
    ) {
      throw new Error("Batch revoked or expired");
    }
  };
  const fresh = () => inventory(root, host, scope, ref);
  const removeLocal = (item: ReviewCheckout, ctx: Context) => {
    const { path, branch, head } = item;
    const safe = withReadOnlyGit(
      () =>
        removed(ctx, item) &&
        ctx.reservations.get(branch.slice("refs/heads/".length))?.length ===
          0 &&
        safeLog(root, join(common, "logs", branch), scope.target) &&
        host.permits(path, branch, true) === true &&
        git(root, "rev-parse", "--verify", branch) === head &&
        git(root, "for-each-ref", "--format=%(refname):%(symref)", branch) ===
          `${branch}:`,
      true
    );
    if (!safe) {
      throw new Error("Local branch retained, review again");
    }
    // Recheck the decision after all Git reads, including the reservation scan.
    check();
    git(root, "update-ref", "--no-deref", "-d", branch, head);
    if (readRef(root, branch).state !== "missing") {
      throw new Error("Branch removal uncertain");
    }
  };
  return withNativeDecision(host, "cleanup", scope, exact, () =>
    host.exclusive(root, () =>
      withGitCoordinationLocks(common, "cleanup-batch", () => {
        check();
        const dir = openAttempt(common, exact);
        record(dir, "begin", {
          actor,
          exact,
          scope,
          session,
        });
        const result = drop ? "removed-with-branch" : "removed-branch-retained";
        const processItem = (item: ReviewCheckout, i: number) => {
          const { path } = item;
          check();
          record(dir, `${i}-intent`, item);
          const live = withReadOnlyGit(
            () => eligible(fresh(), path, drop),
            true
          );
          if (!live || sha256Json(live) !== sha256Json(item)) {
            record(dir, `${i}-result`, "skipped");
            return "skipped";
          }
          check();
          git(root, "worktree", "remove", "--", path);
          const after = withReadOnlyGit(
            () =>
              inventory(
                root,
                host,
                scope,
                ref,
                item.branch.slice("refs/heads/".length)
              ),
            true
          );
          if (!removed(after, item)) {
            throw new Error("Removal uncertain");
          }
          record(dir, `${i}-removed`, item);
          if (drop) {
            removeLocal(item, after);
          }
          record(dir, `${i}-result`, result);
          return result;
        };
        return exact.manifest.items.map(processItem);
      })
    )
  );
};
const resultAt = (file: string) => {
  try {
    const result: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (
      result === "skipped" ||
      result === "removed-branch-retained" ||
      result === "removed-with-branch"
    ) {
      return result;
    }
  } catch {
    // A result may be missing or partially written after interruption.
  }
  return "unresolved";
};
export const reconcileBatch = (root: string, review: Review) =>
  withReadOnlyGit(() => {
    if (sha256Json(review.manifest) !== review.digest) {
      throw new Error("Invalid review");
    }
    const inv = captureInventory(root, { skipWorktreeStatus: true });
    const parent = journal(inv.repository.commonGitDirectory, review.digest);
    const attempt = attempts(parent);
    const dir = join(parent, String(attempt));
    const begin = JSON.parse(readFileSync(join(dir, "begin.json"), "utf8"));
    if (sha256Json(begin.exact) !== sha256Json(review)) {
      throw new Error("Receipt mismatch");
    }
    return review.manifest.items.map((item, i) => {
      const file = join(dir, `${i}-result.json`);
      const reading = readRef(root, item.branch);
      const absentBranch = reading.state === "missing" ? "" : null;
      return {
        attempt,
        branch: reading.state === "present" ? reading.objectId : absentBranch,
        checkoutAbsent:
          provenCheckoutAbsent(item.path) &&
          inv.worktrees.every((row) => row.path !== item.path),
        item,
        receipt: reading.state === "failed" ? "unresolved" : resultAt(file),
      };
    });
  }, true);
const validOid = /^[0-9a-f]+$/u;
const zeros = /^0+$/u;
const recovered = (root: string, target: string, oid: string) => {
  if (!validOid.test(oid) || oid.length !== target.length) {
    return false;
  }
  if (zeros.test(oid) || oid === target) {
    return true;
  }
  const proof = runGit(
    root,
    ["--no-replace-objects", "merge-base", "--is-ancestor", oid, target],
    true
  );
  if (proof.timedOut || proof.stderr || proof.exitCode > 1) {
    throw new Error("Unknown recovery history");
  }
  return proof.exitCode === 0;
};
const safeLog = (root: string, file: string, target: string) => {
  if (provenCheckoutAbsent(file)) {
    return true;
  }
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) {
    return false;
  }
  const contents = readFileSync(file, "utf8");
  if (!contents.endsWith("\n")) {
    return false;
  }
  const tips = new Set<string>();
  for (const line of contents.slice(0, -1).split("\n")) {
    const [oldTip, newTip] = line.split(" ", 2);
    if (!(oldTip && newTip)) {
      return false;
    }
    tips.add(oldTip);
    tips.add(newTip);
  }
  return (
    tips.size <= 128 &&
    Array.from(tips).every((oid) => recovered(root, target, oid))
  );
};
const recoverySafe = (root: string, admin: string, target: string) => {
  const orig = join(admin, "ORIG_HEAD");
  return (
    (provenCheckoutAbsent(orig) ||
      (lstatSync(orig).isFile() &&
        recovered(root, target, readFileSync(orig, "utf8").trimEnd()))) &&
    safeLog(root, join(admin, "logs", "HEAD"), target)
  );
};
export interface KeptCheckout {
  ignored: string[];
  path: string;
  reason: string;
  unmerged: string[];
}
const reportKept = (ctx: Context, path: string): KeptCheckout => {
  const [row] = ctx.inv.worktrees.filter((item) => item.path === path);
  const unknown = {
    ignored: [],
    path,
    reason: "No safe linked checkout inspection",
    unmerged: [],
  };
  if (
    !row?.headSha ||
    row.locked ||
    row.prunable ||
    row.isPrimary ||
    row.isCurrent ||
    row.bare ||
    !row.branch ||
    ctx.claims.some((c) => c.path === path && c.state !== "released") ||
    ctx.host.permits(path, `refs/heads/${row.branch}`, false) !== true
  ) {
    return unknown;
  }
  const unmerged = git(
    ctx.root,
    "rev-list",
    row.headSha,
    "--not",
    ctx.scope.target
  )
    .split("\n")
    .filter(Boolean);
  const ignored = runGit(path, [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "-z",
  ])
    .stdout.split("\0")
    .filter(Boolean);
  return {
    ignored,
    path,
    reason:
      unmerged.length || ignored.length
        ? "Unmerged or ignored content"
        : "Ownership, content or recovery evidence prevents removal",
    unmerged,
  };
};

// A native close observer may only invite review. It has no removal path.
export const afterClosure = (observer: {
  closed: () => boolean;
  lastShown: () => Review | null;
  saveShown: (preview: Review) => boolean;
  preview: () => Review;
  show: (preview: Review, kept: readonly KeptCheckout[]) => boolean;
  threshold?: number | false;
}) => {
  try {
    if (observer.threshold === false || observer.closed() !== true) {
      return "idle";
    }
    const previous = observer.lastShown();
    const next = offerBatch(
      observer.preview,
      previous,
      observer.show,
      observer.threshold
    );
    if (!next || next === previous) {
      return "idle";
    }
    return observer.saveShown(screened(next)) === true
      ? "shown"
      : "baseline-unavailable";
  } catch {
    return "unavailable";
  }
};

// Keep locks, journal, probes and both Git mutations in one sanitized binding.
export const executeBatch = (...args: Parameters<typeof executeBound>) =>
  withReadOnlyGit(() => {
    if (
      Object.keys(process.env).some(
        (key) =>
          key.toUpperCase().startsWith("GIT_") && key !== key.toUpperCase()
      )
    ) {
      throw new Error("Ambiguous Git environment");
    }
    return executeBound(...args);
  }, true);
