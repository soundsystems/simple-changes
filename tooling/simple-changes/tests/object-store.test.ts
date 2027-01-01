import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { captureInventory } from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import {
  OBJECT_STORE_GARBAGE_WARNING_KIB,
  OBJECT_STORE_LOOSE_WARNING_COUNT,
  objectStoreWarnings,
  parseObjectStore,
} from "../../../skills/simple-changes/scripts/lib/object-store.ts";
import { renderInventory } from "../../../skills/simple-changes/scripts/lib/report.ts";
import { validateSchema } from "../../../skills/simple-changes/scripts/lib/schema.ts";
import { repositoryStatusFor } from "../../../skills/simple-changes/scripts/lib/status-all.ts";
import { diskSpaceAdvice } from "../../../skills/simple-changes/scripts/simple-changes.ts";
import { createTestRepository, type TestRepository } from "./helpers.ts";

let fixtures: TestRepository[] = [];
afterEach(() => {
  for (const fixture of fixtures) {
    fixture.cleanup();
  }
  fixtures = [];
});

describe("object-store health", () => {
  test("inventory and status report git count-objects, garbage included, and warn above the thresholds", () => {
    const fixture = createTestRepository();
    fixtures.push(fixture);
    // Git counts garbage inside the fan-out folders, where a killed
    // operation leaves it.
    mkdirSync(join(fixture.root, ".git", "objects", "aa"), { recursive: true });
    writeFileSync(
      join(fixture.root, ".git", "objects", "aa", "tmp_obj_leftover"),
      "x".repeat(4096)
    );
    const bare = captureInventory(fixture.root);
    expect(bare.objectStore).toBeUndefined();
    const inventory = captureInventory(fixture.root, {
      includeObjectStore: true,
    });
    expect(inventory.baselineDigest).toBe(bare.baselineDigest);
    for (const value of [inventory, bare, { ...bare, objectStore: null }]) {
      expect(validateSchema<typeof value>("inventory", value)).toEqual(value);
    }
    expect(() =>
      validateSchema("inventory", { ...bare, objectStore: { count: "oops" } })
    ).toThrow();
    expect(inventory.objectStore).toMatchObject({ garbage: 1, warnings: [] });
    expect(inventory.objectStore?.sizeGarbageKiB).toBeGreaterThanOrEqual(0);
    expect(inventory.objectStore?.count).toBeGreaterThan(0);
    expect(renderInventory(inventory)).toContain("Object store: ");
    const status = repositoryStatusFor(fixture.root);
    expect(status.objectStore).toEqual(inventory.objectStore);
  });

  test("warns above the thresholds and names them", () => {
    const quiet = {
      count: OBJECT_STORE_LOOSE_WARNING_COUNT,
      garbage: 3,
      inPack: 10,
      packs: 1,
      prunePackable: 0,
      sizeGarbageKiB: OBJECT_STORE_GARBAGE_WARNING_KIB,
      sizeKiB: 1,
      sizePackKiB: 1,
    };
    expect(objectStoreWarnings(quiet)).toEqual([]);
    const loud = objectStoreWarnings({
      ...quiet,
      count: OBJECT_STORE_LOOSE_WARNING_COUNT + 1,
      sizeGarbageKiB: OBJECT_STORE_GARBAGE_WARNING_KIB + 1,
    });
    expect(loud).toHaveLength(2);
    expect(loud.join("\n")).toContain("loose objects");
    expect(loud.join("\n")).toContain("garbage");
    expect(loud.join("\n")).toContain("count-objects");
    expect(loud.join("\n")).not.toContain("Simple Changes runs");
  });
});

test("diagnostics do not expose alternate paths, duplicate, partial or unsafe counters", () => {
  const ok =
    "count: 1\nsize: 2\nin-pack: 0\npacks: 0\nsize-pack: 0\nprune-packable: 0\ngarbage: 0\nsize-garbage: 0\n";
  const stats = parseObjectStore(`${ok}alternate: /private/other\n`);
  expect(stats?.count).toBe(1);
  expect(JSON.stringify(stats)).not.toContain("private");
  expect(parseObjectStore(`${ok}count: 2\n`)).toBeNull();
  expect(parseObjectStore("count: 0\n")).toBeNull();
  expect(
    parseObjectStore(ok.replace("count: 1", "count: 9007199254740992"))
  ).toBeNull();
});
test("only out-of-space errors suggest read-only diagnostics", () => {
  for (const message of [
    "ENOSPC: write",
    "fatal: No space left on device",
    "There is not enough space on the disk",
    "disk full",
  ]) {
    expect(diskSpaceAdvice(message)).toContain("git count-objects -vH");
    expect(diskSpaceAdvice(message)).toContain(
      "simple-changes doctor --repo PATH"
    );
  }
  expect(diskSpaceAdvice("unrelated failure")).toBe("unrelated failure");
});
