import { completeListing } from "./git-complete.ts";

/**
 * The object store's health, as `git count-objects -v` reports it: loose
 * objects, packs, and the unrecognized files that Git reports under
 * `objects/`, which nothing cleans up by itself (#30). Inventory and status
 * report the figures and warn above a threshold; Simple Changes never runs
 * gc or deletes garbage, since Git's gc can drop objects that only another
 * checkout holds.
 */
export interface ObjectStoreHealth {
  /** Loose objects. */
  count: number;
  /** Garbage files under `objects/`, which Git does not read. */
  garbage: number;
  /** Objects in packs. */
  inPack: number;
  packs: number;
  /** Loose objects a pack already holds, which `git prune-packed` removes. */
  prunePackable: number;
  /** Disk space the garbage takes, in KiB. */
  sizeGarbageKiB: number;
  /** Disk space the loose objects take, in KiB. */
  sizeKiB: number;
  /** Disk space the packs take, in KiB. */
  sizePackKiB: number;
  warnings: string[];
}

/** Loose objects above this count are a warning. */
export const OBJECT_STORE_LOOSE_WARNING_COUNT = 20_000;
/** Garbage above this size, 500 MiB, is a warning. */
export const OBJECT_STORE_GARBAGE_WARNING_KIB = 500 * 1024;

const COUNT_LINE = /^([a-z-]+): ([0-9]+)$/u;

const toGiB = (kib: number): string => `${(kib / 1024 / 1024).toFixed(2)} GiB`;

/** The warnings the figures earn, each naming the threshold and what to run. */
export const objectStoreWarnings = (
  health: Omit<ObjectStoreHealth, "warnings">
): string[] => {
  const warnings: string[] = [];
  if (health.count > OBJECT_STORE_LOOSE_WARNING_COUNT) {
    warnings.push(
      `The object store holds ${health.count} loose objects, more than ${OBJECT_STORE_LOOSE_WARNING_COUNT}. Inspect with git count-objects -vH before planning maintenance.`
    );
  }
  if (health.sizeGarbageKiB > OBJECT_STORE_GARBAGE_WARNING_KIB) {
    warnings.push(
      `The object store holds ${health.garbage} garbage file${health.garbage === 1 ? "" : "s"} taking ${toGiB(health.sizeGarbageKiB)}, more than ${toGiB(OBJECT_STORE_GARBAGE_WARNING_KIB)}. Inspect with git count-objects -vH. These may include files still in use.`
    );
  }
  return warnings;
};

/**
 * The object store's health read with `git count-objects -v` in `cwd`, or
 * null when Git could not answer whole; a listing cut short is asked again
 * once. Reads only.
 */
export const objectStoreHealth = (cwd: string): ObjectStoreHealth | null => {
  try {
    const answer = completeListing(cwd, ["count-objects", "-v"], "\n");
    if (answer.exitCode !== 0 || answer.stdout === "") {
      return null;
    }
    return parseObjectStore(answer.stdout);
  } catch {
    return null;
  }
};
export const parseObjectStore = (output: string): ObjectStoreHealth | null => {
  const figures = new Map<string, number>();
  for (const line of output.split("\n")) {
    if (line === "" || line.startsWith("alternate: ")) {
      continue;
    }
    const match = COUNT_LINE.exec(line);
    if (!match) {
      return null;
    }
    const n = Number(match[2]);
    if (!(Number.isSafeInteger(n) && match[1]) || figures.has(match[1])) {
      return null;
    }
    figures.set(match[1], n);
  }
  const figure = (name: string): number | null => figures.get(name) ?? null;
  const read = {
    count: figure("count"),
    garbage: figure("garbage"),
    inPack: figure("in-pack"),
    packs: figure("packs"),
    prunePackable: figure("prune-packable"),
    sizeGarbageKiB: figure("size-garbage"),
    sizeKiB: figure("size"),
    sizePackKiB: figure("size-pack"),
  };
  if (Object.values(read).some((value) => value === null)) {
    return null;
  }
  const health = read as Omit<ObjectStoreHealth, "warnings">;
  return { ...health, warnings: objectStoreWarnings(health) };
};

/** One line for the inventory and status renderers. */
export const renderObjectStore = (health: ObjectStoreHealth | null): string =>
  health === null
    ? "Object store: could not be read"
    : `Object store: ${health.count} loose objects (${health.sizeKiB} KiB), ${health.packs} pack${health.packs === 1 ? "" : "s"} holding ${health.inPack} objects (${health.sizePackKiB} KiB), ${health.garbage} garbage file${health.garbage === 1 ? "" : "s"} (${health.sizeGarbageKiB} KiB)`;
