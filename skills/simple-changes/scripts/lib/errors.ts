/**
 * What a refusal may name beside its message, for the local refusal log
 * (`refusal-log.ts`): `guard`, the stable ID of the rule that refused, when
 * its message does not start with one; `blockers`, every finalization
 * blocker kind that stood, when the refusal is an unfinished finalization.
 */
export interface SimpleChangesErrorOptions extends ErrorOptions {
  blockers?: readonly string[];
  guard?: string;
}

export class SimpleChangesError extends Error {
  readonly blockers: readonly string[];
  readonly exitCode: number;
  readonly guard: string | null;

  static withCause(
    message: string,
    exitCode: number,
    cause: unknown,
    options: Omit<SimpleChangesErrorOptions, "cause"> = {}
  ): SimpleChangesError {
    return new SimpleChangesError(message, exitCode, { ...options, cause });
  }

  constructor(
    message: string,
    exitCode: number,
    options?: SimpleChangesErrorOptions
  ) {
    super(message, options);
    this.name = "SimpleChangesError";
    this.exitCode = exitCode;
    this.guard = options?.guard ?? null;
    this.blockers = options?.blockers ?? [];
  }
}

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
