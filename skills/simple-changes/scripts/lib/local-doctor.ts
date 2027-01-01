import { lstatSync, realpathSync, statfsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { locateRepository } from "./inventory.ts";
import { objectStoreHealth, renderObjectStore } from "./object-store.ts";
import { configuredWorkRoot } from "./work-directory.ts";

interface Probe {
  label: string;
  path: string;
}
interface Capacity {
  freeBytes: number | null;
  freeFileSlots: number | null;
}
interface Volume extends Capacity {
  device: string | null;
  locations: Array<Probe & { measuredAt: string }>;
  warnings: string[];
}

export const MIN_FREE_BYTES = 2 * 1024 ** 3;
export const MIN_FREE_FILE_SLOTS = 10_000;

const count = (value: bigint): number | null =>
  value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : null;

/** Native filesystems may not report inode/file-slot capacity at all. */
export const capacityFrom = (stats: {
  bavail: bigint;
  bsize: bigint;
  frsize?: bigint;
  files: bigint;
  ffree: bigint;
}): Capacity => {
  const blockSize =
    stats.frsize && stats.frsize > 0n ? stats.frsize : stats.bsize;
  return {
    freeBytes: blockSize > 0n ? count(stats.bavail * blockSize) : null,
    freeFileSlots:
      stats.files > 0n && stats.ffree <= stats.files
        ? count(stats.ffree)
        : null,
  };
};

export const capacityWarnings = (capacity: Capacity): string[] => {
  const warnings: string[] = [];
  if (capacity.freeBytes !== null && capacity.freeBytes < MIN_FREE_BYTES) {
    warnings.push(
      "Less than 2 GiB available; new clones, packs and builds may fail."
    );
  }
  if (
    capacity.freeFileSlots !== null &&
    capacity.freeFileSlots < MIN_FREE_FILE_SLOTS
  ) {
    warnings.push(
      "Fewer than 10,000 free file slots; new files can fail even with free bytes."
    );
  }
  return warnings;
};

// A not-yet-created scratch directory is measured at its nearest existing
// ancestor. Never create a probe file, follow a dangling link's parent as if
// it were the target, or turn permission errors into a capacity estimate.
const measurementPath = (path: string): string => {
  let candidate = resolve(path);
  for (;;) {
    try {
      lstatSync(candidate);
      break;
    } catch (error) {
      const parent = dirname(candidate);
      if (
        (error as NodeJS.ErrnoException).code !== "ENOENT" ||
        parent === candidate
      ) {
        throw error;
      }
      candidate = parent;
    }
  }
  return realpathSync(candidate);
};

const inspectLocations = (probes: Probe[]) => {
  const volumes: Volume[] = [];
  const unreadable: Probe[] = [];
  for (const probe of probes) {
    try {
      const measuredAt = measurementPath(probe.path);
      const stats = statfsSync(measuredAt, { bigint: true });
      const { dev } = statSync(measuredAt, { bigint: true });
      // Some hosts do not supply a usable device identity. Keep their
      // measurements separate rather than falsely claiming one volume.
      const device = dev > 0n ? dev.toString() : null;
      const location = { ...probe, measuredAt };
      const existing =
        device === null
          ? undefined
          : volumes.find((volume) => volume.device === device);
      if (existing) {
        existing.locations.push(location);
        continue;
      }
      const capacity = capacityFrom(stats);
      volumes.push({
        ...capacity,
        device,
        locations: [location],
        warnings: capacityWarnings(capacity),
      });
    } catch {
      unreadable.push(probe);
    }
  }
  return { unreadable, volumes };
};

export const localDoctor = (directory: string) => {
  const common = locateRepository(directory).repository.commonGitDirectory;
  const probes: Probe[] = [
    { label: "Requested checkout path", path: resolve(directory) },
    { label: "Shared Git directory", path: common },
    { label: "Local object store", path: join(common, "objects") },
    { label: "Host temporary directory", path: tmpdir() },
  ];
  const unknown: string[] = [];
  try {
    probes.push({
      label: "Agent scratch root",
      path: configuredWorkRoot(process.env),
    });
  } catch {
    unknown.push("Agent scratch root configuration is invalid.");
  }
  return {
    ...inspectLocations(probes),
    notes: [
      "Capacity is a point-in-time estimate, not a reservation or quota check. Other checkouts or destinations may use different volumes.",
      "Git's garbage count can include files in use. These figures do not prove the cause of an out-of-space failure, or that anything can be safely removed.",
      "Preserve work; investigate capacity on the affected volume and plan separately approved maintenance when Git operations have stopped. This report changes nothing.",
      ...unknown,
    ],
    objectStore: objectStoreHealth(directory),
  };
};

export const renderDoctor = (
  report: ReturnType<typeof localDoctor>
): string => {
  const lines = [
    "Local repository doctor (read-only)",
    renderObjectStore(report.objectStore),
    ...(report.objectStore?.warnings ?? []),
  ];
  for (const volume of report.volumes) {
    lines.push(
      `Volume ${volume.device ?? "(identity unavailable)"}: ${volume.freeBytes ?? "unknown"} bytes available; ${volume.freeFileSlots ?? "unknown"} free file slots`
    );
    for (const location of volume.locations) {
      lines.push(
        `  ${location.label}: ${location.path} (measured at ${location.measuredAt})`
      );
    }
    lines.push(...volume.warnings);
  }
  for (const probe of report.unreadable) {
    lines.push(`${probe.label}: ${probe.path}: capacity unavailable`);
  }
  lines.push(...report.notes);
  return `${lines.join("\n")}\n`;
};
