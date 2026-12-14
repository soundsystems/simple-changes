const SECRET_PATTERNS = [
  /\b(?:(?:ghp|github_pat|sk_(?:live|test))_|(?:glpat|xox[baprs])[_-])[A-Za-z0-9_-]{8,}\b/gu,
  /\b(?:token|password|secret|api[_-]?key)\s*[:=]\s*\S+/giu,
  /\bBearer\s+\S+/giu,
] as const;

export const redactSecrets = (value: string): string => {
  let redacted = value;
  for (const pattern of SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, "[REDACTED]");
  }
  return redacted;
};

/** A URL's user information, such as `https://user:token@host/`. */
export const URL_CREDENTIALS_PATTERN = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/giu;

const REDACTED_ARGUMENT = "[REDACTED]";

// A bare flag, never with an attached value: `-e`, or `--skill-dir`.
const SAFE_FLAG = /^(?:-[A-Za-z0-9]|--[A-Za-z0-9][A-Za-z0-9-]*)$/u;

// A plain word or path, such as `skill`, `check`, or `scripts/tool.ts`,
// never one that starts like a flag with its value attached (`-pVALUE`).
const SAFE_WORD = /^[A-Za-z0-9._/@+][A-Za-z0-9._/@+-]*$/u;

// What splits a bare flag or a plain word or path into runs of letters and
// digits.
const SEPARATOR = /[/._@+-]/u;

// The start of a known credential form, first or right after a separator.
const CREDENTIAL_PREFIX =
  /(?:^|[/._@+-])(?:(?:gh[oprsu]|github_pat|glpat|gldt|glrt|glptt|glcbt|xox[abprs]|[prs]k[_-](?:live|test))[_-]|npm_|pypi-|hf_|A[KS]IA[A-Z0-9]|AIza|ya29\.|eyJ)/u;

// A run this long is a key, a hash, or a token, whatever its mix of letters
// and digits; the parts of an ordinary path are shorter.
const LONG_RUN = 16;

// A run this long looks random when it mixes upper case, lower case, and
// digits or switches between them this often.
const RANDOM_RUN = 8;
const RANDOM_RUN_SWITCHES = 3;
const MIXED_CASES_AND_DIGITS = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/u;

// So does an argument whose runs switch this often in all.
const RANDOM_ARGUMENT_SWITCHES = 8;

// A switch: a letter then a digit, a digit then a letter, or a lower-case
// letter then an upper-case one.
const SWITCH = /[A-Za-z](?=\d)|\d(?=[A-Za-z])|[a-z](?=[A-Z])/gu;

const switchesIn = (run: string): number => run.match(SWITCH)?.length ?? 0;

const looksRandom = (run: string): boolean =>
  run.length >= RANDOM_RUN &&
  (MIXED_CASES_AND_DIGITS.test(run) || switchesIn(run) >= RANDOM_RUN_SWITCHES);

/**
 * Whether a bare flag or a plain word or path may hold a credential: one
 * that `redactSecrets` or URL credential removal would change, one with a
 * known credential form's start, or one whose runs of letters and digits
 * include a long one, a random-looking one, or many switches in all.
 */
const mayHoldCredential = (argument: string): boolean => {
  if (
    redactSecrets(argument) !== argument ||
    argument.search(URL_CREDENTIALS_PATTERN) !== -1 ||
    CREDENTIAL_PREFIX.test(argument)
  ) {
    return true;
  }
  const runs = argument.split(SEPARATOR);
  return (
    runs.some((run) => run.length >= LONG_RUN || looksRandom(run)) ||
    runs.reduce((total, run) => total + switchesIn(run), 0) >=
      RANDOM_ARGUMENT_SWITCHES
  );
};

// A long flag whose name suggests its value is a credential.
const SECRET_FLAG_NAME =
  /auth|bearer|cert|cookie|cred|header|jwt|key|otp|pass|secret|session|sign|token/iu;

// Whether the argument after `flag` may be its value and a credential: the
// value of a flag whose name suggests one, or of a one-letter flag, whose
// name says nothing (`-p VALUE`, `-H VALUE`).
const flagHidesNext = (flag = ""): boolean =>
  flag.startsWith("-") &&
  (!flag.startsWith("--") || SECRET_FLAG_NAME.test(flag));

/**
 * A command line as it may be hashed, recorded, or shown, never as it runs.
 * The program (`argv[0]`) is kept, apart from what `redactSecrets` and URL
 * credentials remove; every later argument is kept only when it is plainly
 * safe and otherwise replaced whole by `[REDACTED]`. Nothing after a
 * one-letter flag or a flag whose name suggests a credential is plainly
 * safe; otherwise, a bare flag is (`-e`, `--skill-dir`, never `--name=VALUE`
 * or `-pVALUE`), and so is a plain word or path of letters, digits, and
 * `._/@+-`, not starting with `-`, unless either may hold a credential
 * (`mayHoldCredential`). This redacts more than it must: a receipt names its
 * smoke command recognizably, never its secrets.
 */
export const redactArgv = (argv: readonly string[]): string[] =>
  argv.map((argument, index) => {
    if (index === 0) {
      return redactSecrets(argument).replace(
        URL_CREDENTIALS_PATTERN,
        "$1[REDACTED]@"
      );
    }
    if (flagHidesNext(argv[index - 1])) {
      return REDACTED_ARGUMENT;
    }
    return (SAFE_FLAG.test(argument) || SAFE_WORD.test(argument)) &&
      !mayHoldCredential(argument)
      ? argument
      : REDACTED_ARGUMENT;
  });
