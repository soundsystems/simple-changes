import { lstatSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { redactSecrets } from "./redact.ts";

// Descriptive evidence only. Never use age, recorded identity, or this
// process observation as permission to take over a run or remove a lock.
interface RecordedLock {
  createdAt: string;
  hostname: string;
  operation: string;
  pid: number;
  token: string;
}

const SAFE_LABEL = /^[A-Za-z0-9._ -]{1,120}$/u;

const safeLabel = (value: string): string =>
  SAFE_LABEL.test(value) && redactSecrets(value) === value
    ? value
    : "[unavailable]";

const recordedLock = (lockPath: string): RecordedLock | null => {
  try {
    if (!lstatSync(lockPath).isDirectory()) {
      return null;
    }
    const ownerPath = join(lockPath, "owner.json");
    const info = lstatSync(ownerPath);
    if (!info.isFile() || info.size > 8192) {
      return null;
    }
    const value = JSON.parse(
      readFileSync(ownerPath, "utf8")
    ) as Partial<RecordedLock> | null;
    if (
      value &&
      typeof value.createdAt === "string" &&
      typeof value.hostname === "string" &&
      typeof value.operation === "string" &&
      typeof value.token === "string" &&
      value.token.length > 0 &&
      typeof value.pid === "number" &&
      Number.isSafeInteger(value.pid) &&
      value.pid > 0
    ) {
      return value as RecordedLock;
    }
  } catch {
    // Another holder may still be creating its owner record.
  }
  return null;
};

export const reportLockHolder = (owner: RecordedLock | null): string => {
  if (!owner) {
    return "Recorded holder is missing or unreadable.";
  }
  const elapsed = Date.now() - Date.parse(owner.createdAt);
  const age =
    Number.isFinite(elapsed) && elapsed >= 0
      ? `${Math.floor(elapsed / 1000)}s since recorded acquisition`
      : "acquisition age unavailable (check clock/metadata)";
  return `Recorded holder: ${safeLabel(owner.operation)}, PID ${owner.pid}, host ${safeLabel(owner.hostname)}, ${age}.`;
};

export const reportLockAt = (path: string): string =>
  reportLockHolder(recordedLock(path));

export const coordinationLockAdvice = (path: string): string => {
  const owner = recordedLock(path);
  const summary = reportLockHolder(owner);
  if (!owner) {
    return `${summary} Re-read after the acquisition finishes; inspect the owning session if still blocked. Preserve the lock.`;
  }
  if (owner.hostname !== hostname()) {
    return `${summary} Check the owning host; local elapsed time cannot prove its owner stopped. Preserve the lock.`;
  }
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") {
      return `${summary} The recorded local PID is absent, not proof the run ended. Inspect loop status and ask the original controller to check surviving work and both lock records. If that session is unavailable, preserve both locks and report the blocked recovery to the owner; do not retry indefinitely or remove a lock by hand.`;
    }
    return `${summary} Cannot verify the holder locally; inspect the original session and permissions. Preserve the lock.`;
  }
  return `${summary} Wait for the current operation to finish, then retry once. Worktree coordination contention is not recovered by --wait-lock.`;
};
