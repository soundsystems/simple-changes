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

// A run of letters and digits long enough to be a key or token.
const OPAQUE_RUN =
  /(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{20,}/u;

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
 * `._/@+-`, not starting with `-`, that holds no long run of mixed letters
 * and digits. This redacts more than it must: a receipt names its smoke
 * command recognizably, never its secrets.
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
    return SAFE_FLAG.test(argument) ||
      (SAFE_WORD.test(argument) && !OPAQUE_RUN.test(argument))
      ? argument
      : REDACTED_ARGUMENT;
  });
