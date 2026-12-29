import {
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import { sha256 } from "./hash.ts";

// A path's own status, or null only when it does not exist: any other
// failure, such as a directory that cannot be searched, throws, so a record
// that may be there never reads as absent.
export const checkoutEntry = (path: string): Stats | null => {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
};

const BACKLINK_END = /\r?\n$/u;
const LINK_TEXT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// Git can lose whole records from an otherwise well-formed listing. Never
// infer a linked checkout is missing from such a listing or an existsSync
// failure. Only an absent worktrees directory permits skipping this walk;
// every registered directory must positively identify its checkout.
export const linkedCheckoutDirectories = (
  common: string
): Array<{ checkout: string; gitDirectory: string }> => {
  const records = join(common, "worktrees");
  const root = checkoutEntry(records);
  if (root === null) {
    return [];
  }
  if (!root.isDirectory()) {
    throw new Error("Expected a directory of linked checkout records.");
  }
  return readdirSync(records).map((name) => {
    const gitDirectory = join(records, name);
    const file = join(gitDirectory, "gitdir");
    if (
      !(
        checkoutEntry(gitDirectory)?.isDirectory() &&
        checkoutEntry(file)?.isFile()
      )
    ) {
      throw new Error("Expected a linked checkout record with a gitdir file.");
    }
    // Relative worktree paths are resolved from their administrative directory.
    const link = LINK_TEXT.decode(readFileSync(file)).replace(BACKLINK_END, "");
    if (
      link.includes("\0") ||
      basename(link) !== ".git" ||
      dirname(link) === "."
    ) {
      throw new Error(
        "The linked checkout record does not name its .git file."
      );
    }
    return { checkout: dirname(resolve(gitDirectory, link)), gitDirectory };
  });
};

// An omitted worktree record or prunable administrative entry does not
// prove a checkout disappeared. Only ENOENT does. lstat also sees dangling
// links. Inconclusive reads keep work and claims; they cannot certify delivery.
export const provenCheckoutAbsent = (path: string): boolean => {
  try {
    return checkoutEntry(path) === null;
  } catch {
    return false;
  }
};

export const slug = (value: string, fallback: string): string => {
  const normalized = value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  return normalized || fallback;
};

// Slugs hold only lowercase letters, digits, and single hyphens between
// them, so `--` separates the fields of a prepared worktree's name without
// ambiguity. Short fields can match compact labels. Only the existing
// path, branch and lease checks establish custody.
const PREPARED_WORKTREE_NAME =
  /^\.simple-changes-[a-z0-9]+(?:-[a-z0-9]+)*(?:--[a-z0-9]+(?:-[a-z0-9]+)*){3}$/u;
const MAX_NAME_BYTES = 255;
const TRAILING_HYPHENS = /-+$/u;

/**
 * Where `prepare-agent` creates an agent's worktree: directly beside the
 * primary checkout, as
 * `<parent of the primary>/.simple-changes-<repository>--<run>--<purpose>--<agent>`.
 * That parent already holds the primary checkout, so `git worktree add`
 * creates only this one directory and Simple Changes never creates a parent
 * folder. Every field is reduced to a slug, so the name holds no path
 * separator or `..` and cannot leave that parent.
 */
export const preparedWorktreePath = (
  primaryCheckout: string,
  fields: { agent: string; purpose: string; run: string },
  commonDirectory = join(primaryCheckout, ".git")
): string => {
  const parent = dirname(primaryCheckout);
  // `slug` trims hyphens before it truncates, so a long value can end in
  // one; trim it again so no field runs into its `--` separator.
  const field = (value: string, fallback: string): string =>
    slug(value, fallback).replace(TRAILING_HYPHENS, "") || fallback;
  const parts = [
    field(basename(primaryCheckout), "repository"),
    field(fields.run, "run"),
    field(fields.purpose, "work"),
    field(fields.agent, "agent"),
  ];
  // Git also uses the basename under the common worktrees directory.
  // Reserve 40 bytes of MAX_PATH for files under the Git directory.
  // This is a conservative budget for new names, not proof of availability.
  const fits = (candidate: string) =>
    Buffer.byteLength(join(commonDirectory, "worktrees", candidate)) < 220 &&
    join(parent, candidate, ".git.lock").length < 260;
  let name = `.simple-changes-${parts.join("--")}`;
  if (process.platform === "win32" && !fits(name)) {
    name = `.simple-changes-${parts.map((part) => (part.length > 12 ? sha256(part).slice(0, 12) : part)).join("--")}`;
  }
  const path = resolve(parent, name);
  if (process.platform === "win32" && !fits(name)) {
    throw new SimpleChangesError(
      "The Windows worktree or its Git directory is too long. Use a shorter checkout path before preparing an author.",
      EXIT_CODES.unsafe,
      { guard: "agent-worktree-name-unsafe" }
    );
  }
  if (
    !PREPARED_WORKTREE_NAME.test(name) ||
    Buffer.byteLength(name) > MAX_NAME_BYTES ||
    dirname(path) !== parent ||
    basename(path) !== name
  ) {
    throw new SimpleChangesError(
      `Refusing to prepare an agent worktree named ${JSON.stringify(name)} beside ${primaryCheckout}.`,
      EXIT_CODES.unsafe,
      { guard: "agent-worktree-name-unsafe" }
    );
  }
  return path;
};

// The older layout: `prepare-agent` placed each worktree under
// `<parent of the primary>/.simple-changes-worktrees/<repository slug>/`.
// Worktrees made there keep working, because every command finds a run's
// worktrees by the paths the run recorded. Simple Changes never removes
// these folders: their names do not prove who made them, and no removal by
// name can be bound to the folder it checked.
export const managedWorktreeDirectories = (
  primaryCheckout: string
): { repository: string; root: string } => {
  const root = resolve(dirname(primaryCheckout), ".simple-changes-worktrees");
  return {
    repository: resolve(root, slug(basename(primaryCheckout), "repository")),
    root,
  };
};

const errorCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException).code;

// The entries of `directory` when it is a real directory, not a symbolic
// link; null when it is missing or anything else.
const realDirectoryEntries = (directory: string): string[] | null => {
  try {
    return lstatSync(directory).isDirectory() ? readdirSync(directory) : null;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw error;
  }
};

// The empty managed folder, then the managed root when that folder is all it
// holds. A folder seen behind a symbolic link is skipped; the result only
// reports what was seen.
const emptyManagedFolders = (primaryCheckout: string): string[] => {
  const { repository, root } = managedWorktreeDirectories(primaryCheckout);
  const anchor = dirname(root);
  if (realpathSync(anchor) !== anchor) {
    return [];
  }
  const rootEntries = realDirectoryEntries(root);
  if (!rootEntries) {
    return [];
  }
  const repositoryEntries = realDirectoryEntries(repository);
  if (repositoryEntries === null) {
    return rootEntries.length === 0 ? [root] : [];
  }
  if (repositoryEntries.length > 0) {
    return [];
  }
  const onlyRepository =
    rootEntries.length === 1 && rootEntries[0] === basename(repository);
  return onlyRepository ? [repository, root] : [repository];
};

/**
 * A non-fatal, informational note naming the managed worktree folders a
 * cleanup left empty; Simple Changes removes none. It suggests no command:
 * a command built from inspected pathnames could act on a folder swapped in
 * after the inspection. Never throws: a folder it cannot inspect is a note.
 */
export const emptyManagedWorktreeFolderNotes = (
  primaryCheckout: string
): string[] => {
  let folders: string[];
  try {
    folders = emptyManagedFolders(primaryCheckout);
  } catch (error) {
    const { root } = managedWorktreeDirectories(primaryCheckout);
    return [
      `Could not inspect the managed worktree folders under ${root}: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
  if (folders.length === 0) {
    return [];
  }
  const [empty, parent] = folders;
  return [
    `Kept the empty managed worktree folder ${empty}${parent ? ` and its parent ${parent}, which holds only that folder` : ""}: Simple Changes never removes a worktree's parent folder.`,
  ];
};
