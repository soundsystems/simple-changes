import {
  type RefusalGuardId,
  USAGE_GUARD,
  type UsageGuard,
} from "./refusal-guards.ts";

type UsageExitCode = typeof EXIT_CODES.usage;

/** A usage error names no guard: the refusal log counts it as `usage`. */
export interface UsageErrorOptions extends ErrorOptions {
  blockers?: never;
  guard?: never;
}

/**
 * What every other refusal names beside its message, for the local refusal
 * log (`refusal-log.ts`): `guard`, the registered ID of the rule that
 * refused (`refusal-guards.ts`); `blockers`, every finalization blocker kind
 * that stood, when the refusal is an unfinished finalization.
 */
export interface GuardedErrorOptions extends ErrorOptions {
  blockers?: readonly string[];
  guard: RefusalGuardId;
}

/**
 * The exit code and options of a refusal: a usage error may omit options,
 * and any other exit code, including one held in a variable, must name its
 * guard, so a refusal site without one fails to compile.
 */
export type RefusalArguments =
  | [exitCode: UsageExitCode, options?: UsageErrorOptions]
  | [exitCode: number, options: GuardedErrorOptions];

type CausedRefusalArguments =
  | [exitCode: UsageExitCode, cause: unknown, options?: UsageErrorOptions]
  | [exitCode: number, cause: unknown, options: GuardedErrorOptions];

export class SimpleChangesError extends Error {
  readonly blockers: readonly string[];
  readonly exitCode: number;
  /** The registered guard that refused, or `usage` for a usage error. */
  readonly guard: RefusalGuardId | UsageGuard;

  static withCause(
    message: string,
    ...[exitCode, cause, options]: CausedRefusalArguments
  ): SimpleChangesError {
    return new SimpleChangesError(
      message,
      ...([exitCode, { ...options, cause }] as RefusalArguments)
    );
  }

  /**
   * A refusal that wraps `error`, its cause, and keeps the wrapped refusal's
   * exit code and guard, or `unsafe` with `guard` when `error` is no
   * refusal (`wrappedRefusal`).
   */
  static wrapping(
    message: string,
    error: unknown,
    guard: RefusalGuardId
  ): SimpleChangesError {
    return new SimpleChangesError(
      message,
      ...wrappedRefusal(error, guard, { cause: error })
    );
  }

  constructor(message: string, ...[exitCode, options]: RefusalArguments) {
    super(message, options);
    this.name = "SimpleChangesError";
    this.exitCode = exitCode;
    this.guard =
      exitCode === EXIT_CODES.usage || options?.guard === undefined
        ? USAGE_GUARD
        : options.guard;
    this.blockers = options?.blockers ?? [];
  }
}

/**
 * The exit code and guard of a refusal that wraps `error`: the wrapped
 * refusal's own when `error` is one, so its count stays with its rule, and
 * otherwise `unsafe` with `guard`. `options` adds a cause when one may be
 * kept.
 */
export const wrappedRefusal = (
  error: unknown,
  guard: RefusalGuardId,
  options: ErrorOptions = {}
): RefusalArguments => {
  if (!(error instanceof SimpleChangesError)) {
    return [EXIT_CODES.unsafe, { ...options, guard }];
  }
  return error.guard === USAGE_GUARD
    ? ([error.exitCode, options] as RefusalArguments)
    : [
        error.exitCode,
        { ...options, blockers: error.blockers, guard: error.guard },
      ];
};

export const EXIT_CODES = {
  inventory: 4,
  // Not an error: `release-notes --version` printed where an older release's
  // notes live instead of the notes themselves.
  outsideWindow: 6,
  success: 0,
  unsafe: 5,
  usage: 2,
  validation: 3,
} as const;
