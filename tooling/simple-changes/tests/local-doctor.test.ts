import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "bun";
import {
  capacityFrom,
  capacityWarnings,
  type localDoctor,
  MIN_FREE_BYTES,
  MIN_FREE_FILE_SLOTS,
} from "../../../skills/simple-changes/scripts/lib/local-doctor.ts";
import { parseObjectStore } from "../../../skills/simple-changes/scripts/lib/object-store.ts";
import { createTestRepository, git, type TestRepository } from "./helpers.ts";

const fixtures: TestRepository[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fixture.cleanup();
  }
});

const cliPath = fileURLToPath(
  new URL(
    "../../../skills/simple-changes/scripts/simple-changes.ts",
    import.meta.url
  )
);

test("capacity handles low bytes, low file slots, and unsupported figures separately", () => {
  const lowSlots = capacityFrom({
    bavail: 10_000_000n,
    bsize: 4096n,
    ffree: 1n,
    files: 8000n,
  });
  expect(lowSlots.freeBytes).toBe(40_960_000_000);
  expect(lowSlots.freeFileSlots).toBe(1);
  expect(capacityWarnings(lowSlots)).toEqual([
    "Fewer than 10,000 free file slots; new files can fail even with free bytes.",
  ]);
  const noBytes = capacityFrom({
    bavail: 0n,
    bsize: 4096n,
    ffree: 0n,
    files: 0n,
  });
  expect(noBytes).toEqual({ freeBytes: 0, freeFileSlots: null });
  expect(capacityWarnings(noBytes)).toHaveLength(1);
  const unsupported = capacityFrom({
    bavail: -1n,
    bsize: 4096n,
    ffree: 0n,
    files: 0n,
  });
  expect(unsupported).toEqual({ freeBytes: null, freeFileSlots: null });
  expect(capacityWarnings(unsupported)).toEqual([]);
  expect(
    capacityFrom({ bavail: 2n ** 60n, bsize: 4096n, ffree: 6n, files: 5n })
  ).toEqual({ freeBytes: null, freeFileSlots: null });
  expect(
    capacityWarnings({
      freeBytes: MIN_FREE_BYTES,
      freeFileSlots: MIN_FREE_FILE_SLOTS,
    })
  ).toEqual([]);
});

test("doctor reports a linked checkout's common object store without touching any files", () => {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  const worktree = join(fixture.base, "linked");
  git(fixture.root, ["worktree", "add", "-b", "linked", worktree]);
  const common = join(fixture.root, ".git");
  const objectDir = join(common, "objects");
  const garbage = join(objectDir, "aa", "tmp_obj_leftover");
  mkdirSync(join(objectDir, "aa"), { recursive: true });
  writeFileSync(garbage, "kept\n");
  const dirty = join(fixture.root, "README.md");
  writeFileSync(dirty, "# dirty primary\n");
  const scratch = join(fixture.base, "scratch", "new");
  const env = {
    ...process.env,
    GIT_DIR: join(fixture.base, "nonexistent"),
    GIT_TRACE: join(fixture.base, "trace.log"),
    SIMPLE_CHANGES_HOST_RESTRICTION: "read-only",
    SIMPLE_CHANGES_WORK_ROOT: scratch,
  };
  // Record the entire tiny fixture, including Git indexes/objects/refs.
  const snapshot = () => {
    const files: Record<string, string> = {};
    for (const name of readdirSync(fixture.base, {
      recursive: true,
      withFileTypes: true,
    })) {
      if (name.isFile()) {
        const path = join(name.parentPath, name.name);
        files[path] = readFileSync(path).toString("base64");
      }
    }
    return files;
  };
  const expected = parseObjectStore(git(worktree, ["count-objects", "-v"]));
  expect(expected?.garbage).toBeGreaterThanOrEqual(1);
  const before = snapshot();
  const run = (extra: string[]) =>
    spawnSync(
      [process.execPath, cliPath, "doctor", "--repo", worktree, ...extra],
      { env, stderr: "pipe", stdout: "pipe" }
    );
  const answer = run(["--json"]);
  expect(answer.exitCode).toBe(0);
  const report = JSON.parse(answer.stdout.toString()) as ReturnType<
    typeof localDoctor
  >;
  expect(report.objectStore).toEqual(expected);
  const locations = report.volumes.flatMap((volume) => volume.locations);
  const coverage = [...locations, ...report.unreadable];
  expect(coverage).toContainEqual(
    expect.objectContaining({ path: resolve(worktree) })
  );
  expect(coverage).toContainEqual(expect.objectContaining({ path: common }));
  expect(coverage).toContainEqual(expect.objectContaining({ path: objectDir }));
  expect(coverage).toContainEqual(expect.objectContaining({ path: scratch }));
  for (const volume of report.volumes) {
    // Windows and some filesystems may leave either metric unknown.
    for (const metric of [volume.freeBytes, volume.freeFileSlots]) {
      if (metric !== null) {
        expect(Number.isSafeInteger(metric) && metric >= 0).toBe(true);
      }
    }
  }
  const scratchLocation = locations.find(({ path }) => path === scratch);
  if (scratchLocation) {
    expect(scratchLocation.measuredAt).toBe(fixture.base);
  }
  const text = run([]);
  expect(text.exitCode).toBe(0);
  expect(text.stdout.toString()).toContain(
    "Local repository doctor (read-only)"
  );
  expect(text.stdout.toString()).toContain("files in use");
  expect(run(["--write"]).exitCode).not.toBe(0);
  expect(existsSync(scratch)).toBe(false);
  expect(existsSync(join(fixture.base, "trace.log"))).toBe(false);
  expect(snapshot()).toEqual(before);
});
