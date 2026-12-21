import { expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import { delimiter, join } from "node:path";
import { captureInventory } from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import { withLoopStateLock } from "../../../skills/simple-changes/scripts/lib/loop-lease-core.ts";
import { guardProposalPublish } from "../../../skills/simple-changes/scripts/lib/proposal-publish-guard.ts";
import {
  emptyReviewLedger,
  heldLoopLock,
  writeReviewLedger,
} from "../../../skills/simple-changes/scripts/lib/review-ledger.ts";
import { createTestRepository, git, writeFixture } from "./helpers.ts";

test.skipIf(process.platform === "win32")(
  "guarded proposal publication requires exact coverage; drafts stay available",
  () => {
    const fixture = createTestRepository();
    const { root, base } = fixture;
    try {
      const remote = join(base, "site.git");
      git(root, ["init", "--bare", remote]);
      git(root, ["remote", "add", "origin", remote]);
      git(root, ["push", "-u", "origin", "main"]);
      git(root, ["switch", "-c", "feature"]);
      git(root, ["commit", "--allow-empty", "-m", "Exact new change"]);
      git(root, ["push", "origin", "feature"]);
      const head = git(root, ["rev-parse", "HEAD"]);
      const raw = captureInventory(root);
      const inventory = {
        ...raw,
        repository: {
          ...raw.repository,
          // The authenticated transport is represented by a local bare Git
          // remote and a bounded stub, never a real provider.
          remoteBindings: [
            {
              fetchUrls: ["https://gitlab.com/fixture/site.git"],
              name: "origin",
              provider: "gitlab",
              pushUrls: ["https://gitlab.com/fixture/site.git"],
            },
          ],
          targetRemote: "origin",
        },
        targetRef: "origin/main",
      };
      const api = {
        iid: 42,
        sha: head,
        source_branch: "feature",
        source_project_id: 11,
        state: "opened",
        target_branch: "main",
        target_project_id: 11,
      };
      const stub = (row: typeof api) => {
        writeFixture(
          base,
          "bin/glab",
          `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(row)}\nJSON\n`
        );
        chmodSync(join(base, "bin/glab"), 0o755);
      };
      stub(api);
      const env = {
        PATH: `${join(base, "bin")}${delimiter}${process.env.PATH ?? ""}`,
      };
      const run = (args: string[]) =>
        guardProposalPublish(["glab", ...args], inventory, env);
      const repo = ["--repo", "https://gitlab.com/fixture/site"];
      const create = [
        "mr",
        "create",
        ...repo,
        "--target-branch",
        "main",
        "--source-branch",
        "feature",
        "--title",
        "Change",
      ];
      const ready = ["mr", "update", "42", ...repo, "--ready"];
      expect(() => run([...create, "--draft"])).not.toThrow();
      expect(() => run(create)).toThrow(head);
      expect(() => run(["mr", "new", ...create.slice(2)])).toThrow(head);
      expect(() => run(["mr", "for", "59", ...repo])).toThrow(
        "explicit merge-request create or draft"
      );
      expect(() => run(["mr", "update", "42", ...repo, "--fill"])).toThrow(
        head
      );
      expect(() => run(ready)).toThrow(head);
      expect(() =>
        run([
          "api",
          "projects/11/merge_requests/42",
          "-X",
          "PUT",
          "-f",
          "title=Ready",
        ])
      ).toThrow("controlled proposal");
      expect(() =>
        run(["api", "projects/11/merge_requests/42/?x=y", "--method=PATCH"])
      ).toThrow("controlled proposal");
      expect(() =>
        run(["api", "projects/11/merge_requests/42/notes", "-f", "body=Hello"])
      ).not.toThrow();
      expect(() =>
        run(["api", "projects/11/merge_requests/42/unknown", "-X", "POST"])
      ).toThrow("controlled proposal");
      expect(() =>
        run([
          "api",
          "projects/11/merge_requests/42/notes",
          "--raw-field",
          "body=https://gitlab.com/fixture/site/-/merge_requests/41",
        ])
      ).not.toThrow();
      expect(() =>
        run([
          "api",
          "-X",
          "GET",
          "-f",
          "page=2",
          "projects/11/merge_requests/42",
        ])
      ).not.toThrow();
      expect(() =>
        run(["api", "projects/11/merge_requests/42", "-XGET", "-fpage=2"])
      ).not.toThrow();
      expect(() =>
        run([
          "api",
          "projects/11/merge_requests/42/discussions/001abc/notes",
          "-f",
          "body=Reviewed 42",
        ])
      ).not.toThrow();
      expect(() =>
        run([
          "api",
          "--hostname",
          "gitlab.com",
          "-XPATCH",
          "projects/11/merge_requests/42",
          "-ftitle=Draft: update",
        ])
      ).toThrow("controlled proposal");

      expect(() =>
        run([...create, "--repo=https://gitlab.com/elsewhere/site"])
      ).toThrow("explicit proposal");
      expect(() =>
        run(["mr", "update", "42", ...repo, "--title", "No longer draft"])
      ).toThrow(head);
      // Existing authorship comes from the test fixture ledger, not a
      // fabricated live harness environment.
      const ledger = emptyReviewLedger();
      ledger.attestations[head] = [
        {
          agent: "fixture-model",
          harness: "codex",
          instance: "fixture-author",
          logicalId: "fixture",
          recordedAt: "2026-01-01T00:00:00.000Z",
          session: "fixture-author-session",
        },
      ];
      const common = raw.repository.commonGitDirectory;
      withLoopStateLock(common, "fixture author", () =>
        writeReviewLedger(heldLoopLock(common, "fixture author"), ledger)
      );
      expect(() => run(create)).not.toThrow();
      expect(() => run(ready)).not.toThrow();
      expect(() => run([...ready, "--target-branch", "other"])).toThrow(
        "while the proposal is still a draft"
      );
      expect(() =>
        run(["mr", "update", "42", ...repo, "--fill", "-b", "other"])
      ).toThrow("while the proposal is still a draft");
      expect(() => run([...create, "--fill"])).toThrow(
        "can push a different head"
      );

      stub({ ...api, sha: "a".repeat(40) });
      expect(() => run(ready)).toThrow("source moved");
      stub({ ...api, source_project_id: 12 });
      expect(() => run(ready)).toThrow("head and target");
    } finally {
      fixture.cleanup();
    }
  }
);
