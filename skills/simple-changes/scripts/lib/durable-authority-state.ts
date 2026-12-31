import {
  closeSync,
  constants,
  fsyncSync,
  openSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";

export const writeExclusiveAuthorityFile = (
  path: string,
  data: string
): void => {
  const descriptor = openSync(path, "wx", 0o600);
  try {
    writeFileSync(descriptor, data, "utf8");
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
};

const syncDirectory = (path: string): void => {
  // Windows FlushFileBuffers requires write access even on directories.
  // Do not create or truncate anything. Failure still blocks the operation.
  const descriptor = openSync(
    path,
    process.platform === "win32" ? constants.O_RDWR : constants.O_RDONLY
  );
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
};

/** Sync new names written into the ledger directory, plus any newly-created
 * ancestor entries. A platform or filesystem which rejects directory fsync
 * is not a durable authority store and must not authorize a provider write. */
export const syncAuthorityDirectory = (
  commonGitDirectory: string,
  directory: string,
  sync: (path: string) => void = syncDirectory
): void => {
  const rel = relative(commonGitDirectory, directory);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new Error("authority-directory-outside-git");
  }
  let path = directory;
  try {
    while (relative(commonGitDirectory, path) !== "") {
      sync(path);
      path = dirname(path);
    }
    sync(path);
  } catch (cause) {
    throw new Error("authority-directory-sync-unavailable", { cause });
  }
};
