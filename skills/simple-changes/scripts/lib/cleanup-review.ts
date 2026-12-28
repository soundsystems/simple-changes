import { sha256Json } from "./hash.ts";

// Advisory only. The inventory owner supplies proven eligible linked checkouts
// after a fresh target read. No state in this record authorizes a removal.
export interface ReviewCheckout {
  branch: string;
  directoryBytes: number | null;
  head: string;
  path: string;
  registration?: string;
}

export interface ReviewScope {
  repository: string;
  targetHead: string;
  targetRef: string;
}

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

export const cleanupReview = (
  scope: ReviewScope,
  eligible: readonly ReviewCheckout[],
  includeLocalBranch = false
) => {
  const { repository, targetRef, targetHead } = scope;
  if (
    !(repository && targetRef && oid.test(targetHead)) ||
    typeof includeLocalBranch !== "boolean"
  ) {
    throw new Error("Missing cleanup review scope");
  }
  const paths = new Set<string>();
  const branches = new Set<string>();
  const items = eligible.map(
    ({ path, branch, head, directoryBytes, registration }) => {
      if (
        !branch.startsWith("refs/heads/") ||
        branch === "refs/heads/" ||
        branch === targetRef ||
        !path ||
        !oid.test(head) ||
        head.length !== targetHead.length ||
        branches.has(branch) ||
        paths.has(path)
      ) {
        throw new Error("Ambiguous cleanup review item");
      }
      if (
        directoryBytes !== null &&
        (!Number.isSafeInteger(directoryBytes) || directoryBytes < 0)
      ) {
        throw new Error("Invalid directory size");
      }
      paths.add(path);
      branches.add(branch);
      return Object.freeze({
        branch,
        directoryBytes,
        head,
        path,
        ...(registration ? { registration } : {}),
      });
    }
  );
  items.sort((a, b) => (a.branch < b.branch ? -1 : 1));
  const manifest = Object.freeze({
    includeLocalBranch,
    items: Object.freeze(items),
    repository,
    schemaVersion: 1,
    targetHead,
    targetRef,
  });
  return Object.freeze({ digest: sha256Json(manifest), manifest });
};

type Preview = ReturnType<typeof cleanupReview>;

// Save a baseline only after a rendered preview. A poll must never consume
// the counter. Compare branch and tip, not changing sizes or target advances.
export const cleanupReviewDue = (
  current: Preview,
  lastShown: Preview | null,
  threshold: number | false = 10
) => {
  if (threshold === false) {
    return false;
  }
  if (!Number.isSafeInteger(threshold) || threshold < 1) {
    throw new Error("Invalid cleanup review threshold");
  }
  if (sha256Json(current.manifest) !== current.digest) {
    throw new Error("Invalid current review");
  }
  if (
    lastShown &&
    (lastShown.manifest.repository !== current.manifest.repository ||
      lastShown.manifest.targetRef !== current.manifest.targetRef ||
      sha256Json(lastShown.manifest) !== lastShown.digest)
  ) {
    throw new Error("Unrelated or changed review baseline");
  }
  const previous = new Map(
    lastShown?.manifest.items.map((item) => [item.branch, item.head])
  );
  return (
    current.manifest.items.filter(
      (item) => previous.get(item.branch) !== item.head
    ).length >= threshold
  );
};
