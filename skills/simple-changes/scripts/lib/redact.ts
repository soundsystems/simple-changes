const SECRET_PATTERNS = [
  /\b(?:ghp|github_pat|glpat|xox[baprs]|sk_(?:live|test))_[A-Za-z0-9_-]{8,}\b/gu,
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

// An option that names a credential, whose value may be the next argument.
const CREDENTIAL_OPTION_PATTERN =
  /^-{1,2}[A-Za-z0-9_.-]*(?:token|password|passwd|secret|api[_-]?key|credentials?|authorization|private[_-]?key)[A-Za-z0-9_.-]*$/iu;

// A header argument that carries a credential, such as `Authorization: ...`.
const CREDENTIAL_HEADER_PATTERN =
  /^\s*(?:authorization|proxy-authorization|cookie)\s*:/iu;

/**
 * A command line as it may be recorded or shown, never as it runs: each
 * argument through `redactSecrets`, URL credentials and credential headers
 * removed, and the value after an option that names a credential
 * (`--token VALUE`) replaced whole.
 */
export const redactArgv = (argv: readonly string[]): string[] =>
  argv.map((argument, index) => {
    const previous = index > 0 ? argv[index - 1] : undefined;
    if (
      (previous !== undefined && CREDENTIAL_OPTION_PATTERN.test(previous)) ||
      CREDENTIAL_HEADER_PATTERN.test(argument)
    ) {
      return "[REDACTED]";
    }
    return redactSecrets(argument).replace(
      URL_CREDENTIALS_PATTERN,
      "$1[REDACTED]@"
    );
  });
