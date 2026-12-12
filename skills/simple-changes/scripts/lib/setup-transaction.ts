import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import { installWithoutReplacing } from "./path-safety.ts";
import { runGit } from "./process.ts";

function refuse(message: string): never {
  const options = { cause: undefined, guard: "policy-changed" as const };
  throw new SimpleChangesError(message, EXIT_CODES.unsafe, options);
}

// A failed rev-parse (including broken repositories and dubious ownership)
// is not evidence that personal setup is safe. Ask Git a repository-independent
// question too and positively walk the directory ancestry, failing on I/O.
export const setupHasRepository = (directory: string): boolean => {
  const result = runGit(directory, ["rev-parse", "--show-toplevel"], true);
  if (result.exitCode === 0 && result.stdout.trim()) {
    return true;
  }
  if (
    result.exitCode !== 128 ||
    process.env.GIT_DIR ||
    process.env.GIT_WORK_TREE ||
    !runGit(directory, ["rev-parse", "--local-env-vars"])
      .stdout.split("\n")
      .includes("GIT_DIR")
  ) {
    return refuse(
      "Could not verify the Git repository for setup. No preferences were saved."
    );
  }
  let path = realpathSync(directory);
  for (;;) {
    const present = (name: string) =>
      lstatSync(join(path, name), { throwIfNoEntry: false });
    if (present(".git") || (present("HEAD") && present("objects"))) {
      return refuse(
        "Git could not inspect this repository. Repair it before saving preferences."
      );
    }
    if (path === dirname(path)) {
      return false;
    }
    path = dirname(path);
  }
};

interface Snapshot {
  bytes: Buffer;
  dev: number;
  ino: number;
  mode: number;
}
const snapshot = (path: string): Snapshot | null => {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) {
    return null;
  }
  if (entry.isSymbolicLink()) {
    throw new SimpleChangesError(
      `Refusing setup path with a symlink ancestor or leaf: ${path}`,
      EXIT_CODES.unsafe,
      { guard: "path-unsafe" }
    );
  }
  if (!entry.isFile()) {
    return refuse(`Setup requires a regular file: ${path}`);
  }
  return {
    bytes: readFileSync(path),
    dev: entry.dev,
    ino: entry.ino,
    mode: entry.mode,
  };
};
const verify = (path: string, expected: Snapshot | null): void => {
  const actual = snapshot(path);
  if (
    actual === expected ||
    (actual &&
      expected &&
      actual.dev === expected.dev &&
      actual.ino === expected.ino &&
      actual.mode === expected.mode &&
      actual.bytes.equals(expected.bytes))
  ) {
    return;
  }
  refuse(
    `Preferences changed during setup: ${path}. Review the new settings and try again.`
  );
};

interface Save {
  after: Snapshot | null;
  before: Snapshot | null;
  path: string;
}
interface Journal {
  expected: Map<string, Snapshot | null>;
  saves: Save[];
}
const transaction = new AsyncLocalStorage<Journal>();

// Reuse the existing format-specific writers and readback checks. Install
// only complete staged files, exclusively when no prior file was read.
export const installSetupFile = (staged: string, path: string): void => {
  const journal = transaction.getStore();
  if (!journal) {
    renameSync(staged, path);
    return;
  }
  const before = journal.expected.get(path);
  if (before === undefined) {
    refuse(`Unplanned setup write: ${path}`);
  }
  const file = snapshot(staged);
  if (!file) {
    refuse(`Missing staged setup file: ${staged}`);
  }
  verify(path, before);
  if (before) {
    renameSync(staged, path);
  } else if (!installWithoutReplacing(staged, path)) {
    refuse(`Another save created ${path} before setup finished.`);
  }
  // Save the expected bytes before readback so a failed verification can undo
  // the installation. A filesystem falling back to COPYFILE_EXCL assigns a new inode.
  const installed = lstatSync(path);
  const after = {
    ...file,
    dev: installed.dev,
    ino: installed.ino,
    mode: installed.mode,
  };
  journal.saves.push({ after, before, path });
  journal.expected.set(path, after);
  verify(path, after);
};

export const removeSetupFile = (path: string): void => {
  const journal = transaction.getStore();
  const before = journal?.expected.get(path);
  if (!(journal && before)) {
    refuse(`Unplanned removal during setup: ${path}`);
  }
  verify(path, before);
  unlinkSync(path);
  journal.saves.push({ after: null, before, path });
  journal.expected.set(path, null);
};

const undo = ({ after, before, path }: Save): void => {
  verify(path, after);
  if (!before) {
    unlinkSync(path);
    return;
  }
  const staged = join(dirname(path), `.${randomUUID()}.rollback.tmp`);
  writeFileSync(staged, before.bytes, { flag: "wx", mode: before.mode });
  try {
    chmodSync(staged, before.mode);
    if (after) {
      renameSync(staged, path);
    } else if (!installWithoutReplacing(staged, path)) {
      refuse(`A new file appeared during rollback: ${path}`);
    }
  } catch (error) {
    unlinkSync(staged);
    throw error;
  }
};

export const withPersonalSetupLock = <T>(
  policyPath: string,
  write: () => T
): T => {
  const lock = join(dirname(policyPath), "setup.lock");
  mkdirSync(dirname(policyPath), { mode: 0o700, recursive: true });
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch (error) {
    const options = { guard: "policy-changed" as const };
    const lockError = new SimpleChangesError(
      `Cannot lock personal setup at ${lock}. Check for another writer and retry.`,
      EXIT_CODES.unsafe,
      { ...options, cause: error }
    );
    throw lockError;
  }
  try {
    return write();
  } finally {
    unlinkSync(lock);
  }
};

export const withSetupTransaction = <T>(
  paths: string[],
  write: () => T,
  createOnly = false
): T => {
  const expected = new Map<string, Snapshot | null>();
  for (const path of paths) {
    const entry = snapshot(path);
    if (entry && createOnly) {
      return refuse(
        `Preferences already exist at ${path}. Use ordinary setup to change them.`
      );
    }
    expected.set(path, entry);
  }
  const journal: Journal = { expected, saves: [] };
  try {
    const result = transaction.run(journal, write);
    for (const [path, value] of journal.expected) {
      verify(path, value);
    }
    return result;
  } catch (error) {
    const failures: unknown[] = [];
    const reverted = new Set<string>();
    for (const save of [...journal.saves].reverse()) {
      if (reverted.has(save.path)) {
        continue;
      }
      reverted.add(save.path);
      // Instruction files may have several managed blocks written in one save.
      const original = journal.saves.find((item) => item.path === save.path);
      try {
        undo({ ...save, before: original?.before ?? null });
      } catch (failure) {
        failures.push(failure);
      }
    }
    if (failures.length) {
      const rollbackError = new AggregateError(
        [error, ...failures],
        "Setup rollback could not restore externally changed files. Inspect the listed files before retrying.",
        { cause: error }
      );
      throw rollbackError;
    }
    throw error;
  }
};
export const setupTransactionActive = (): boolean =>
  transaction.getStore() !== undefined;
