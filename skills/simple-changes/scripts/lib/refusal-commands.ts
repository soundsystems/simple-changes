// ---------------------------------------------------------------------------
// Which refused commands the refusal log records
//
// Every command and subcommand the CLI dispatches is listed here, by the
// words that name it, with what it may do. A refusal of a command that may
// write is logged; so is a refusal of a read-only guard check, since a guard
// firing is what the log counts; a read-only command never writes, so its
// refusals are not logged. A test keeps this table equal to the commands
// `simple-changes help` lists and `references/setup-and-policy.md` names.

/** What a command may do, which decides whether its refusals are logged. */
export type RefusalCommandKind = "guard-check" | "read-only" | "writes";

export const REFUSAL_COMMANDS = {
  "--help": "read-only",
  "--version": "read-only",
  "-h": "read-only",
  "-v": "read-only",
  "acknowledge-update": "writes",
  "author attest": "writes",
  "author commit": "writes",
  "author coverage": "guard-check",
  "branch audit": "read-only",
  doctor: "read-only",
  "fork create": "writes",
  "harness stop-hook": "writes",
  help: "read-only",
  "hold add": "writes",
  "hold check": "guard-check",
  "hold publish": "writes",
  "hold release": "writes",
  "hold status": "read-only",
  "hold waive": "writes",
  initialize: "writes",
  inventory: "read-only",
  "loop accept-paused-change": "writes",
  "loop adopt-worktree": "writes",
  "loop allow": "writes",
  "loop archive-legacy-resume": "writes",
  "loop archive-recorded": "writes",
  "loop close-equivalent": "writes",
  "loop dispose-worktree": "writes",
  "loop draft-outcome": "writes",
  "loop emergency record": "writes",
  "loop emergency status": "read-only",
  "loop end": "writes",
  "loop exec": "writes",
  "loop finalize": "writes",
  "loop guard": "guard-check",
  "loop hold-unit": "writes",
  "loop independent-merge-status": "read-only",
  "loop legacy-archive-status": "read-only",
  "loop queue-status": "read-only",
  "loop rebaseline": "writes",
  "loop reconcile-remote-branches": "writes",
  "loop record-outcome": "writes",
  "loop record-scope": "writes",
  "loop recover": "writes",
  "loop recover-post-cleanup": "writes",
  "loop refresh-scope": "writes",
  "loop replan": "writes",
  "loop replan-status": "read-only",
  "loop retain-worktree": "writes",
  "loop retire-absent-worktree": "writes",
  "loop start": "writes",
  "loop status": "read-only",
  "loop takeover": "writes",
  // The turn-end hook writes only its session index.
  "loop turn-check": "read-only",
  "loop verify": "guard-check",
  "migration apply": "writes",
  "migration decision": "read-only",
  "negotiate-changelog": "read-only",
  "paired-mobile": "read-only",
  "permissions bundle": "read-only",
  "prepare-agent": "writes",
  preview: "read-only",
  "proposal audit": "read-only",
  "proposal draft-status": "read-only",
  "proposal preflight-publish": "guard-check",
  "proposal record-authors": "writes",
  "proposal record-decision": "writes",
  "proposal record-review": "writes",
  "proposal waive-coverage": "writes",
  "proposal-signatures": "read-only",
  prune: "writes",
  "release-delivery": "read-only",
  "release-gate": "read-only",
  "release-install": "writes",
  "release-notes": "read-only",
  "release-tag": "writes",
  "remote-inventory build": "writes",
  "report friction": "read-only",
  "report refusals": "read-only",
  "review-loop-rule refresh": "writes",
  "reviewer room": "read-only",
  "scratch-file-rule refresh": "writes",
  setup: "writes",
  "setup-recovery": "writes",
  "skill check": "read-only",
  status: "read-only",
  validate: "read-only",
  "validate-changelog-release-set": "read-only",
  "validate-changelog-transaction": "read-only",
  "verify-markdown": "read-only",
  version: "read-only",
  workdir: "writes",
  "workdir remove": "writes",
  "worktree archives": "read-only",
  "worktree attach": "writes",
  "worktree claim": "writes",
  "worktree cleanup": "writes",
  "worktree detach": "writes",
  "worktree equivalence": "read-only",
  "worktree observe": "read-only",
  "worktree pause": "writes",
  "worktree prepare": "writes",
  "worktree prune-archives": "writes",
  "worktree refresh-index": "writes",
  "worktree release": "writes",
  "worktree request": "read-only",
  "worktree restore-archive": "writes",
  "worktree resume-ready": "writes",
  "worktree status": "read-only",
  "worktree takeover": "writes",
} as const satisfies Record<string, RefusalCommandKind>;

export type RefusalCommandName = keyof typeof REFUSAL_COMMANDS;

const KNOWN: ReadonlyMap<string, RefusalCommandKind> = new Map(
  Object.entries(REFUSAL_COMMANDS)
);
// Commands whose first positional names a subcommand.
const WITH_SUBCOMMANDS: ReadonlySet<string> = new Set(
  [...KNOWN.keys()].flatMap((name) => {
    const [command, subcommand] = name.split(" ");
    return subcommand === undefined ? [] : [command ?? ""];
  })
);

/**
 * What the refusal log reads of a command line: the CLI parser's own options
 * (`parseCommandLine`), never a reading of its own, so the two cannot read a
 * line apart, even one whose arguments the parser refused.
 */
export interface ParsedCommandWords {
  dryRun: boolean;
  mode?: string | undefined;
  positional: readonly string[];
  yes?: boolean | undefined;
}

/** What the log records for a refused command line, when it records one. */
export interface RefusalCommandLine {
  /** Whether its refusal is logged. */
  logged: boolean;
  /**
   * The registered command and subcommand words, `<command> unknown` for an
   * unregistered subcommand, or `unknown`: never a word the user typed that
   * is not a registered name.
   */
  name: string;
}

/**
 * The registered name of `command` with `positional`, and whether its
 * refusal is logged: never for a read-only command, a `--dry-run`, or a
 * preview-mode run.
 */
export const refusalCommandLine = (
  command: string,
  parsed: ParsedCommandWords
): RefusalCommandLine => {
  const [first, second] = parsed.positional;
  const name =
    [`${command} ${first} ${second}`, `${command} ${first}`, command].find(
      (candidate) => KNOWN.has(candidate)
    ) ??
    (WITH_SUBCOMMANDS.has(command)
      ? `${command} ${first === undefined ? "" : "unknown"}`.trim()
      : "unknown");
  const kind = KNOWN.get(name);
  return {
    logged:
      kind !== "read-only" &&
      !parsed.dryRun &&
      (name !== "setup-recovery" || parsed.yes === true) &&
      parsed.mode !== "preview" &&
      // A command whose every subcommand is read-only stays read-only.
      !(
        kind === undefined &&
        WITH_SUBCOMMANDS.has(command) &&
        [...KNOWN].every(
          ([known, knownKind]) =>
            !known.startsWith(`${command} `) || knownKind === "read-only"
        )
      ),
    name,
  };
};
