import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { semver, version } from "bun";
export const animatedTerminal = (input: {
  ci: boolean;
  columns: number;
  interactive: boolean;
  motion: boolean;
  term: string;
  version: string;
}): boolean =>
  input.interactive &&
  !input.ci &&
  input.motion &&
  input.term !== "" &&
  input.term !== "dumb" &&
  input.columns >= 54 &&
  semver.satisfies(input.version, ">=1.3.14");

export const showSplash = async (): Promise<void> => {
  if (
    !animatedTerminal({
      ci: Boolean(process.env.CI),
      columns: process.stdout.columns ?? 0,
      interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      motion: !(
        process.env.NO_COLOR !== undefined ||
        process.env.NO_MOTION !== undefined ||
        process.env.REDUCE_MOTION !== undefined
      ),
      term: process.env.TERM ?? "",
      version,
    })
  ) {
    return;
  }
  try {
    // A copied Skill can lack the npm-only optional renderer or native binary.
    // Resolve locally first; never auto-install packages just to draw a welcome.
    // Bun's resolver may download a package in standalone Skills. Only a
    // packaged CLI (or its source checkout) has the pinned manifest here.
    const root = resolve(import.meta.dir, "../../../..");
    const manifest = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8")
    );
    if (manifest.name !== "simple-changes") {
      return;
    }
    for (const dependency of [
      "@effect/ui-opentui",
      "@opentui/core",
      "effect",
    ]) {
      const installed = [join(root, "node_modules"), resolve(root, "..")].some(
        (directory) => {
          try {
            const pkg = JSON.parse(
              readFileSync(join(directory, dependency, "package.json"), "utf8")
            );
            return pkg.version === manifest.optionalDependencies?.[dependency];
          } catch {
            return false;
          }
        }
      );
      if (!installed) {
        return;
      }
    }
    const { animate } = await import("./setup-renderer.ts");
    await animate();
  } catch {
    // Static text and confirmation are independent of rendering.
  }
};
