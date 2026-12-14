import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";

const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const locks = new AsyncLocalStorage<{ path: string; files: string[] }>();
function stop(message: string): never {
  throw new SimpleChangesError(message, EXIT_CODES.unsafe, {
    guard: "policy-changed",
  });
}
const writePrivate = (path: string, data: Buffer | string) => {
  writeFileSync(path, data, { flag: "wx", mode: 0o600 });
};

// No destination is touched until all its original bytes and the index have
// been written. An interrupted setup must remain inspectable without a PID.
export const saveSetupOriginals = (
  originals: ReadonlyMap<string, { bytes: Buffer; mode: number } | null>
) => {
  const lock = locks.getStore();
  if (!lock) {
    return;
  }
  const entries = [...originals].map(([path, before], index) => {
    if (!before) {
      return { backup: null, path };
    }
    const backup = `before-${index}`;
    writePrivate(join(lock.path, backup), before.bytes);
    lock.files.push(backup);
    return { backup, mode: before.mode % 0o1000, path };
  });
  writePrivate(
    join(lock.path, "originals.json"),
    JSON.stringify(entries, null, 2)
  );
  lock.files.push("originals.json");
};

export const withPersonalSetupLock = <T>(
  policyPath: string,
  write: () => T
): T => {
  const dir = dirname(policyPath);
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const id = randomUUID();
  const path = join(dir, "setup.lock");
  const stage = join(dir, `.setup-${id}`);
  mkdirSync(stage, { mode: 0o700 });
  // Publish a fully populated non-empty directory in one rename. A second
  // cooperating writer cannot rename over it, even on POSIX.
  try {
    writePrivate(
      join(stage, "owner.json"),
      JSON.stringify({
        hostname: hostname(),
        id,
        pid: process.pid,
        schemaVersion: 1,
      })
    );
    if (lstatSync(path, { throwIfNoEntry: false })) {
      stop("Setup lock exists.");
    }
    renameSync(stage, path);
  } catch (error) {
    if (lstatSync(join(stage, "owner.json"), { throwIfNoEntry: false })) {
      unlinkSync(join(stage, "owner.json"));
    }
    rmdirSync(stage);
    const lockError = new SimpleChangesError(
      "Cannot lock setup. Wait for the other writer or inspect interrupted setup with setup-recovery.",
      EXIT_CODES.unsafe,
      { cause: error, guard: "policy-changed" }
    );
    throw lockError;
  }
  const lock = { files: ["owner.json"], path };
  let keep = false;
  try {
    return locks.run(lock, write);
  } catch (error) {
    keep = error instanceof AggregateError;
    throw error;
  } finally {
    // Unpublish before cleanup. Never remove any unrecognized contents.
    const target = keep ? join(dir, `setup.recovered-${id}`) : stage;
    renameSync(path, target);
    if (!keep) {
      for (const file of lock.files) {
        unlinkSync(join(target, file));
      }
      rmdirSync(target);
    }
  }
};

const readInterruptedOwner = (path: string) => {
  const owner = join(path, "owner.json");
  if (
    !(
      lstatSync(path, { throwIfNoEntry: false })?.isDirectory() &&
      lstatSync(owner, { throwIfNoEntry: false })?.isFile()
    )
  ) {
    stop(
      "No recoverable setup directory. Leave any legacy or unknown lock untouched."
    );
  }
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(owner, "utf8"));
  } catch {
    return stop("Could not read setup owner. Leave the lock untouched.");
  }
  if (
    !(
      data &&
      typeof data === "object" &&
      "schemaVersion" in data &&
      data.schemaVersion === 1 &&
      "id" in data &&
      typeof data.id === "string" &&
      uuid.test(data.id) &&
      "hostname" in data &&
      data.hostname === hostname() &&
      "pid" in data &&
      typeof data.pid === "number" &&
      Number.isSafeInteger(data.pid) &&
      data.pid > 0 &&
      data.pid <= 2_147_483_647
    )
  ) {
    stop(
      "Setup owner is unknown or on another host. Leave the lock untouched."
    );
  }
  try {
    process.kill(data.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") {
      return data.id;
    }
  }
  return stop(
    "The setup process is still running or could not be checked. Wait and retry."
  );
};

// This is an explicit handback, not a stale-lock timeout. Never execute the
// journal as instructions or overwrite edits made after an interrupted save.
export const recoverSetup = (policyPath: string, confirmedId?: string) => {
  const dir = dirname(policyPath);
  const path = join(dir, "setup.lock");
  const attemptId = readInterruptedOwner(path);
  const archive = join(dir, `setup.recovered-${attemptId}`);
  if (confirmedId === undefined) {
    return {
      archived: false,
      attemptId,
      path,
      summary:
        "Interrupted setup found. Inspect the private originals here. To archive them and release only this lock, use setup-recovery --attempt-id " +
        attemptId +
        " --confirm.",
    };
  }
  if (
    confirmedId !== attemptId ||
    lstatSync(archive, { throwIfNoEntry: false }) ||
    readInterruptedOwner(path) !== attemptId
  ) {
    stop("Setup changed. Inspect again before recovery.");
  }
  // Fixed, nonempty destination prevents concurrent recoveries of this same
  // id from moving a fresh lock into an already completed archive.
  renameSync(path, archive);
  return {
    archived: true,
    attemptId,
    path: archive,
    summary:
      "Lock released. No preferences restored or rewritten. Compare originals.json and private backups with current settings before retrying setup.",
  };
};
