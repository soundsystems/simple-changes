import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { spawn } from "bun";
import { inspectChangelogCoordination } from "./changelog-coordination.ts";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import {
  compatibleChangelogs,
  inspectPreset,
  presetPath,
  presetPolicy,
  presetRecord,
} from "./full-self-drive.ts";
import { ensureStateDirectory } from "./git-location.ts";
import { captureInventory } from "./inventory.ts";
import { resolveChangelogInstallCommand } from "./onboarding.ts";
import {
  DEFAULT_POLICY,
  loadPolicy,
  resolvePersonalPolicyPath,
  writePolicyFile,
  writeRepositoryPolicyTrustReceipt,
} from "./policy.ts";
import { withPersonalSetupLock } from "./setup-recovery.ts";
import { showSplash } from "./setup-splash.ts";
import {
  installSetupFile,
  removeSetupFile,
  setupHasRepository,
  withSetupTransaction,
} from "./setup-transaction.ts";

interface StyleWriter {
  communicationPaths: (primary: string | null) => {
    personal: string;
    repository: string | null;
  };
  writeCommunication: (
    path: string,
    style: "ultra-simple",
    personal: boolean
  ) => unknown;
}
interface PresetOptions {
  agentId?: string;
  disablePreset?: boolean;
  fullSelfDrive?: boolean;
  json: boolean;
  quickStart?: boolean;
  repo: string;
  scope?: "user" | "repository" | "run";
  yes: boolean;
}
type Lock = <T>(
  repo: string,
  common: string,
  agent: string | undefined,
  description: string,
  write: () => T
) => Promise<T>;
const stop = (message: string): never => {
  const options = { cause: undefined, guard: "policy-changed" as const };
  throw new SimpleChangesError(message, EXIT_CODES.unsafe, options);
};
const ask = async (question: string): Promise<boolean> => {
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return (
      (await prompt.question(`${question} [y/N] `)).trim().toLowerCase() === "y"
    );
  } finally {
    prompt.close();
  }
};

const allowedPackages = new Set([
  "simple-changelogs",
  "simple-changelogs-mobile",
  "simple-changelogs-skill-maintainer",
  "simple-changelogs-web",
  "simple-changelogs-web-cms",
]);
const compatibleProvider = async (
  primary: string,
  interactive: boolean
): Promise<string | null> => {
  const state = inspectChangelogCoordination(primary);
  const existing = compatibleChangelogs(state);
  if (existing) {
    return existing;
  }
  const { command } = resolveChangelogInstallCommand(state);
  const question = "Install Simple Changelogs to set up Full Self-Drive?";
  if (!interactive) {
    return stop(
      `${question} With approval, run ${command}, then repeat setup to review and confirm. Nothing was enabled.`
    );
  }
  if (!(await ask(`${command}\n${question}`))) {
    return null;
  }
  const args = command.split(" ");
  if (
    args.length !== 6 ||
    args[0] !== "bunx" ||
    args[1] !== "skills" ||
    args[2] !== "add" ||
    args[3] !== "https://gitlab.com/soundsystems/simple-changelogs" ||
    args[4] !== "--skill" ||
    !allowedPackages.has(args[5] ?? "")
  ) {
    return stop(
      "Could not determine the compatible Simple Changelogs package."
    );
  }
  const child = spawn(args, {
    cwd: primary,
    stderr: "inherit",
    stdin: "inherit",
    stdout: "inherit",
  });
  if (
    (await child.exited) !== 0 ||
    !compatibleChangelogs(inspectChangelogCoordination(primary))
  ) {
    return stop(
      "A compatible Simple Changelogs was not verified. Nothing was enabled."
    );
  }
  return compatibleChangelogs(inspectChangelogCoordination(primary));
};

const present = (path: string) =>
  Boolean(lstatSync(path, { throwIfNoEntry: false }));
const firstUse = (repo: string | null, common: string | null) => {
  const personal = resolvePersonalPolicyPath();
  const paths = [personal];
  if (repo && common) {
    paths.push(
      join(repo, ".simple-changes.json"),
      join(common, "simple-changes/policy-trust.json"),
      presetPath(common)
    );
  }
  const saved = paths.find(present);
  if (saved) {
    return stop(
      `First-time setup cannot replace ${saved}. Review your existing settings instead.`
    );
  }
  return paths;
};

const installMarker = (
  primary: string,
  common: string,
  provider: string
): void => {
  const path = presetPath(common);
  ensureStateDirectory(common, dirname(path));
  const staged = join(dirname(path), `.${randomUUID()}.fsd.tmp`);
  const contents = `${JSON.stringify(presetRecord(primary, provider), null, 2)}\n`;
  writeFileSync(staged, contents, { flag: "wx", mode: 0o600 });
  try {
    if (present(path)) {
      const previous = JSON.parse(readFileSync(path, "utf8"));
      if (
        previous.schemaVersion !== 1 ||
        previous.preset !== "full-self-drive" ||
        previous.repository !== primary
      ) {
        stop(
          "Inspect the existing Full Self-Drive marker before replacing it."
        );
      }
    }
    installSetupFile(staged, path);
    if (inspectPreset(primary, common)?.status !== "enabled") {
      stop("Could not verify the Full Self-Drive installation.");
    }
  } finally {
    rmSync(staged, { force: true });
  }
};

const baseline = (delegate: boolean) => ({
  ...DEFAULT_POLICY,
  changelogHandling: delegate
    ? ("delegate-if-available" as const)
    : ("preserve-and-report" as const),
});
const saveBaseline = (
  path: string,
  primary: string | null,
  common: string | null,
  delegate: boolean
) => {
  writePolicyFile(path, baseline(delegate), !primary);
  if (primary && common) {
    writeRepositoryPolicyTrustReceipt(
      primary,
      common,
      "confirmed-setup-user",
      "Confirmed the recommended review-only setup."
    );
  }
};

const quickStart = async (
  { communicationPaths, writeCommunication }: StyleWriter,
  options: PresetOptions,
  lock: Lock,
  interactive: boolean
) => {
  const repository = setupHasRepository(options.repo)
    ? captureInventory(options.repo).repository
    : null;
  if (
    options.scope === "run" ||
    (!repository && options.scope === "repository")
  ) {
    throw new SimpleChangesError(
      "Quick start requires a repository or personal scope.",
      EXIT_CODES.usage
    );
  }
  const primary = repository?.primaryCheckout ?? null;
  const common = repository?.commonGitDirectory ?? null;
  const personal = options.scope === "user" || !primary;
  const paths = firstUse(primary, common);
  const policyPath = personal
    ? resolvePersonalPolicyPath()
    : join(primary, ".simple-changes.json");
  const styles = communicationPaths(primary);
  const style = personal ? styles.personal : styles.repository;
  if (!style || present(style)) {
    return stop(
      "A style setting already exists. Review it with ordinary setup."
    );
  }
  paths.push(style);
  const delegate = inspectChangelogCoordination(primary).capabilityAvailable;
  const policy = baseline(delegate);
  const summary = `I'll check your change and give you a link to review. Nothing will go live.\nSave Ultra-Simple Mode and ask before pushing. ${delegate ? "Delegate changelogs when available." : "Preserve and report changelogs."}\n${policyPath}\n${style}`;
  const confirmed =
    options.yes || (interactive && (await ask(`${summary}\nUse this setup?`)));
  if (confirmed) {
    const write = () =>
      withPersonalSetupLock(resolvePersonalPolicyPath(), () =>
        withSetupTransaction(
          paths,
          () => {
            if (
              primary !==
                (setupHasRepository(options.repo)
                  ? captureInventory(options.repo).repository.primaryCheckout
                  : null) ||
              delegate !==
                inspectChangelogCoordination(primary).capabilityAvailable
            ) {
              return stop(
                "The repository or changelog provider changed. Review setup again."
              );
            }
            writeCommunication(style, "ultra-simple", personal);
            saveBaseline(
              policyPath,
              personal ? null : primary,
              common,
              delegate
            );
          },
          true
        )
      );
    if (common) {
      await lock(options.repo, common, options.agentId, "quick setup", write);
    } else {
      write();
    }
  }
  return {
    confirmed,
    path: policyPath,
    policy,
    style,
    summary: `${summary}\n${confirmed ? "Saved. Continue the original request." : "No settings saved. Use --confirm only after agreement, or setup for other options."}`,
    written: confirmed,
  };
};

const summarizePreset = (
  policy: ReturnType<typeof presetPolicy>,
  primary: string,
  disable: boolean,
  fresh: boolean
): string => {
  const summary = disable
    ? "Turn off Full Self-Drive and restore the underlying settings?"
    : [
        "Welcome to Full Self-Drive",
        "Simple Changes + Simple Changelogs -> [ FSD ]",
        "Ultra-Simple Mode. Routine checks and review run automatically. With Simple Changelogs configured, approved releases use automatic version selection unless its policy says otherwise. Previews never tag.",
        `Autopilot: ${policy.defaultFinish === "ship" && policy.productionDeploy === "allow" ? "on" : "limited by saved permissions"}. Finish: ${policy.defaultFinish}. Handoff: ${policy.handoffTiming}. Production: ${policy.productionDeploy}. Push: ${policy.gitPushAuthorization}. Migrations: ${policy.migrationHandling} (${policy.migrationTargets.length} authorized targets). Changelogs: ${policy.changelogHandling}.`,
        "No new access. Review-only stays review-only. Secrets, destructive operations and out-of-scope changes still require approval.",
        `Local to ${primary}.${fresh ? " Saves safe review defaults in .simple-changes.json." : ""} Turn off with setup --full-self-drive --disable --confirm.`,
      ].join("\n");
  return summary;
};
const changePreset = ({
  path,
  saved,
  primary,
  common,
  stored,
  disable,
  provider,
  fresh,
}: {
  path: string;
  saved: string | null;
  primary: string;
  common: string;
  stored: ReturnType<typeof loadPolicy>;
  disable: boolean;
  provider: string | null;
  fresh: boolean;
}) => {
  if (
    (present(path) ? readFileSync(path, "utf8") : null) !== saved ||
    JSON.stringify(loadPolicy(primary, { commonGitDirectory: common })) !==
      JSON.stringify(stored)
  ) {
    return stop("The current setup changed. Review it again.");
  }
  if (disable) {
    const marker = JSON.parse(saved ?? "{}");
    if (
      marker.preset !== "full-self-drive" ||
      marker.schemaVersion !== 1 ||
      marker.repository !== primary
    ) {
      return stop("Refusing to remove an unrecognized preset file.");
    }
    removeSetupFile(path);
    return;
  }
  if (
    !provider ||
    compatibleChangelogs(inspectChangelogCoordination(primary)) !== provider
  ) {
    return stop(
      "The Simple Changelogs installation changed. Review setup again."
    );
  }
  if (fresh) {
    saveBaseline(join(primary, ".simple-changes.json"), primary, common, true);
  }
  installMarker(primary, common, provider);
};
const confirmFsd = async (
  options: PresetOptions,
  interactive: boolean,
  disable: boolean,
  summary: string
) => {
  if (options.yes) {
    return true;
  }
  if (!interactive) {
    return false;
  }
  if (!disable) {
    await showSplash();
  }
  return ask(
    `${summary}\n${disable ? "Disable" : "Enable"} Full Self-Drive? (No cancels.)`
  );
};

const fullSelfDrive = async (
  options: PresetOptions,
  lock: Lock,
  interactive: boolean
) => {
  if (options.scope !== undefined) {
    throw new SimpleChangesError(
      "Full Self-Drive is local to one clone; omit --scope.",
      EXIT_CODES.usage
    );
  }
  const { repository } = captureInventory(options.repo);
  const { primaryCheckout: primary, commonGitDirectory: common } = repository;
  const path = presetPath(common);
  const disable = Boolean(options.disablePreset);
  const current = inspectPreset(primary, common);
  if (disable && !current) {
    return { summary: "Full Self-Drive is already off.", written: false };
  }
  const provider = disable
    ? null
    : await compatibleProvider(primary, interactive && !options.yes);
  if (!(disable || provider)) {
    return { summary: "Setup canceled. No settings changed.", written: false };
  }
  const stored = loadPolicy(primary, { commonGitDirectory: common });
  const fresh = stored.source === "default";
  const policy = presetPolicy(fresh ? baseline(true) : stored.value);
  const files = fresh && !disable ? firstUse(primary, common) : [path];
  if (present(path) && !lstatSync(path).isFile()) {
    return stop("Refusing to touch an invalid preset file.");
  }
  const saved = present(path) ? readFileSync(path, "utf8") : null;
  const summary = summarizePreset(policy, primary, disable, fresh);
  const confirmed = await confirmFsd(options, interactive, disable, summary);
  if (!confirmed) {
    return {
      confirmed,
      path,
      policy,
      summary: `${summary}\nNo settings saved. Use --confirm only after agreement.`,
      written: false,
    };
  }
  await lock(
    options.repo,
    common,
    options.agentId,
    "Full Self-Drive setup",
    () =>
      withPersonalSetupLock(resolvePersonalPolicyPath(), () =>
        withSetupTransaction(
          files,
          () => {
            changePreset({
              common,
              disable,
              fresh,
              path,
              primary,
              provider,
              saved,
              stored,
            });
          },
          fresh && !disable
        )
      )
  );
  return {
    confirmed,
    path,
    policy,
    summary: `${summary}\nFull Self-Drive ${disable ? "disabled" : "enabled"}.`,
    written: confirmed,
  };
};

export const runPresetSetup = async (
  options: PresetOptions,
  lock: Lock,
  style: StyleWriter
) => {
  const interactive = Boolean(
    !(options.json || process.env.CI) &&
      process.stdin.isTTY &&
      process.stdout.isTTY
  );
  return options.quickStart
    ? await quickStart(style, options, lock, interactive)
    : await fullSelfDrive(options, lock, interactive);
};
