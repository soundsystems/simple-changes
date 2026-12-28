import { expect, test } from "bun:test";
import {
  cleanupReview,
  cleanupReviewDue,
} from "../../../skills/simple-changes/scripts/lib/cleanup-review.ts";

const scope = {
  repository: "fixture",
  targetHead: "a".repeat(40),
  targetRef: "refs/heads/main",
};
const rows = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    branch: `refs/heads/b${i}`,
    directoryBytes: null,
    head: "b".repeat(40),
    path: `/fixture/${i}`,
  }));
test("threshold counts new branch tips since the displayed preview", () => {
  const last = cleanupReview(scope, rows(10));
  expect(cleanupReviewDue(last, null)).toBe(true);
  expect(cleanupReviewDue(last, last)).toBe(false);
  expect(cleanupReviewDue(cleanupReview(scope, rows(19)), last)).toBe(false);
  expect(cleanupReviewDue(cleanupReview(scope, rows(20)), last)).toBe(true);
  expect(cleanupReviewDue(cleanupReview(scope, rows(924)), last, false)).toBe(
    false
  );
  expect(cleanupReviewDue(cleanupReview(scope, rows(11)), last, 1)).toBe(true);
  expect(() => cleanupReviewDue(last, null, 0)).toThrow();
});
test("manifest binds exact local scope, HEAD, bytes and targets", () => {
  const data = rows(2);
  const review = cleanupReview(scope, data);
  expect(review.manifest.includeLocalBranch).toBe(false);
  expect(cleanupReview(scope, data, true).digest).not.toBe(review.digest);
  expect(cleanupReview(scope, data.reverse()).digest).toBe(review.digest);
  const advanced = cleanupReview(
    { ...scope, targetHead: "c".repeat(40) },
    data
  );
  expect(advanced.digest).not.toBe(review.digest);
  expect(cleanupReviewDue(advanced, review, 1)).toBe(false);
  for (const row of data) {
    row.head = "d".repeat(40);
  }
  expect(cleanupReview(scope, data).digest).not.toBe(review.digest);
  expect(Object.isFrozen(review.manifest.items[0])).toBe(true);
  expect(() => cleanupReview(scope, [...data, ...data])).toThrow();
  expect(() =>
    cleanupReviewDue(review, { ...review, digest: "changed" })
  ).toThrow();
});
