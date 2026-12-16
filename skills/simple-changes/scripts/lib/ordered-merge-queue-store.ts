import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import {
  syncAuthorityDirectory,
  writeExclusiveAuthorityFile,
} from "./durable-authority-state.ts";
import { ensureStateDirectory } from "./git-location.ts";
import { sha256Json } from "./hash.ts";
import { withAsyncStateLock } from "./loop-lease-core.ts";
import type { OrderedQueueStore } from "./ordered-merge-queue.ts";

export const orderedMergeQueueFileStore = (
  commonGitDirectory: string,
  sync = syncAuthorityDirectory
): OrderedQueueStore => ({
  exclusive: (target, operation) =>
    withAsyncStateLock(commonGitDirectory, "ordered merge queue", async () => {
      const directory = ensureStateDirectory(
        commonGitDirectory,
        join(commonGitDirectory, "simple-changes", "ordered-merge-queue")
      );
      const filename = join(directory, `${sha256Json(target)}.json`);
      return await operation({
        read() {
          try {
            if (!lstatSync(filename).isFile()) {
              throw new Error("Ordered queue ledger is not a regular file");
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
              return null;
            }
            throw error;
          }
          const record = JSON.parse(readFileSync(filename, "utf8"));
          if (!record?.state || sha256Json(record.state) !== record.digest) {
            throw new Error("Ordered queue ledger integrity check failed");
          }
          return record.state;
        },
        save(state) {
          const temporary = `${filename}.${randomUUID()}.tmp`;
          writeExclusiveAuthorityFile(
            temporary,
            JSON.stringify({ digest: sha256Json(state), state })
          );
          renameSync(temporary, filename);
          sync(commonGitDirectory, directory);
        },
      });
    }),
});
