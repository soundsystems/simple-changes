import { expect, test } from "bun:test";
import { file } from "bun";

const references = new URL(
  "../../../skills/simple-changes/references/",
  import.meta.url
);

test("remote cleanup evidence never doubles as exact deletion approval", async () => {
  const text = await file(
    new URL("cleanup-and-completion.md", references)
  ).text();
  expect(text).toContain("Keep the branch\n   without exact approval");
  expect(text).toContain("A candidate is not permission.");
  expect(text).toContain(
    "do not delegate deletion to an automatic forge option"
  );
});

test("hosted CI guide distinguishes a local monitor timeout from a remote deadline", async () => {
  const text = await file(new URL("providers/gitlab.md", references)).text();
  const guidance = text
    .split("## Gate merges on hosted CI")[1]
    ?.split("## Recover a passed pipeline")[0];
  expect(guidance).toContain("monitor timing out can stop observation");
  expect(guidance).toContain("verification deadline might instead cancel");
  expect(guidance).toContain("same run, attempt, head and base");
  expect(guidance).toContain("verification pending, never passed");
});
