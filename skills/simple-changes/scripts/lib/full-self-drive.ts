import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { inspectChangelogCoordination } from "./changelog-coordination.ts";
import { assertNoSymlinkAncestors } from "./path-safety.ts";
import type { ChangelogCoordination, RepoPolicy } from "./types.ts";

export const presetPath = (common: string): string =>
  assertNoSymlinkAncestors(common, "simple-changes/full-self-drive.json");
const runtime = resolve(import.meta.dir, "../simple-changes.ts");
export const compatibleChangelogs = (
  coordination: ChangelogCoordination
): string | null => {
  const selected = coordination.guidanceUpdate.provider;
  if (
    !(
      selected &&
      coordination.capabilityAvailable &&
      coordination.providerEvidence === "marker"
    )
  ) {
    return null;
  }
  const scripts = resolve(selected, "../scripts");
  try {
    const marker = JSON.parse(
      readFileSync(resolve(selected, "../changelog-provider.json"), "utf8")
    );
    if (
      !(
        [marker.requestVersions, marker.receiptVersions].every(
          (versions) => Array.isArray(versions) && versions.includes(1)
        ) &&
        ["lib/full-self-drive.ts", "setup.ts", "handoff.ts"].every((file) =>
          existsSync(join(scripts, file))
        )
      )
    ) {
      return null;
    }
    return realpathSync(join(scripts, "setup.ts"));
  } catch {
    return null;
  }
};

export const presetRecord = (primary: string, companion: string) => ({
  enabled: true,
  preset: "full-self-drive",
  repository: realpathSync(primary),
  schemaVersion: 1,
  simpleChangelogs: realpathSync(companion),
  simpleChanges: realpathSync(runtime),
});

export interface PresetStatus {
  message: string;
  path: string;
  status: "enabled" | "unavailable";
}

export const inspectPreset = (
  primary: string,
  common: string
): PresetStatus | null => {
  const path = join(common, "simple-changes/full-self-drive.json");
  const unavailable: PresetStatus = {
    message:
      "Full Self-Drive is unavailable. Verify both skills and run setup --full-self-drive again. Your original settings apply.",
    path,
    status: "unavailable",
  };
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) {
      return null;
    }
    if (
      !stat.isFile() ||
      (process.platform !== "win32" && stat.mode % 64 !== 0) ||
      presetPath(common) !== path
    ) {
      return unavailable;
    }
    const selected = compatibleChangelogs(
      inspectChangelogCoordination(primary)
    );
    if (!selected) {
      return unavailable;
    }
    const saved = JSON.parse(readFileSync(path, "utf8"));
    const expected = presetRecord(primary, selected);
    if (Object.entries(expected).some(([key, value]) => saved[key] !== value)) {
      return unavailable;
    }
    return {
      message:
        "Full Self-Drive is on. Only authorized delivery and migration steps run automatically. Explicit review requests still stop at review.",
      path,
      status: "enabled",
    };
  } catch {
    return unavailable;
  }
};

// Never synthesize deploy, push, migration or break-glass authority. Autopilot
// may run only where the trusted policy already permits automatic production.
// A saved manual handoff, ask-on-every-step or narrower finish is a ceiling.
export const presetPolicy = (policy: RepoPolicy): RepoPolicy => ({
  ...policy,
  ...(policy.defaultFinish === "ship" &&
  policy.productionDeploy === "allow" &&
  policy.handoffTiming === "confirm-ready" &&
  policy.questions === "blocking-only" &&
  policy.shippingMode === "standard"
    ? { handoffTiming: "automatic" }
    : {}),
});
