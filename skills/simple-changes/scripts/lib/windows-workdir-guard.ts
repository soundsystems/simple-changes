import { spawnSync } from "node:child_process";
import { win32 } from "node:path";
import { fileURLToPath } from "node:url";

type WindowsWorkDirectoryAction =
  | "ancestor"
  | "private"
  | "ensure"
  | "prefix"
  | "file"
  | "create"
  | "identity"
  | "identity-prefix";

const identityPattern = /^[a-f0-9]{48}$/u;
const lineBreakPattern = /\r?\n/u;
const proofPattern = /^proof ([1-9][0-9]*) ([1-9][0-9]*)$/u;
const pathSeparatorPattern = /[/\\]/u;

/** Native build-time helper; unavailable or malformed proof = fail closed.
 * The distribution must include the source-verified Windows executable.
 * No runtime compiler, shell, execution-policy change or PATH lookup. */
export const checkWindowsWorkDirectory = (
  action: WindowsWorkDirectoryAction,
  path: string
): { identities: string[]; exists: boolean } => {
  const helper = fileURLToPath(
    new URL("./windows-workdir-guard.exe", import.meta.url)
  );
  const result = spawnSync(helper, [action, path], {
    encoding: "utf8",
    maxBuffer: 64 * 1024,
    timeout: 30_000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      result.stderr?.trim() ||
        result.error?.message ||
        "Packaged Windows directory ACL proof is unavailable."
    );
  }
  const lines = result.stdout.trim().split(lineBreakPattern);
  if (lines.pop() !== "ok") {
    throw new Error("Malformed Windows directory proof.");
  }
  const identities = action === "identity" || action === "identity-prefix";
  const prefix = action === "prefix" || action === "identity-prefix";
  if (!(identities || prefix)) {
    if (lines.length) {
      throw new Error("Unexpected Windows directory proof.");
    }
    return { exists: true, identities: [] };
  }
  const proof = proofPattern.exec(lines.pop() ?? "");
  // The helper and caller independently count root plus ordinary components.
  // Regex/segment validation in the helper rejects ambiguous spellings.
  const expected =
    1 +
    path
      .slice(win32.parse(path).root.length)
      .split(pathSeparatorPattern)
      .filter(Boolean).length;
  const count = Number(proof?.[1]);
  const total = Number(proof?.[2]);
  if (
    !proof ||
    total !== expected ||
    count > total ||
    (!prefix && count !== total) ||
    (identities
      ? lines.length !== count ||
        lines.some((line) => !identityPattern.test(line))
      : lines.length !== 0)
  ) {
    throw new Error("Malformed Windows directory identity or existence proof.");
  }
  return { exists: count === total, identities: lines };
};
