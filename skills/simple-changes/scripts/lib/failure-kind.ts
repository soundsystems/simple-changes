export const NO_SPACE =
  /\b(?:ENOSPC|no space left on device|disk full|not enough space on (?:the )?disk)\b/iu;

const rules = [
  [
    "provider-rate-limit",
    /\b(?:HTTP(?: error)? 429|Too Many Requests)\b/iu,
    "Wait for the provider's retry window. Recheck the current head before retrying.",
  ],
  [
    "host-storage",
    NO_SPACE,
    "Run the read-only doctor for the affected repository and check the destination volume. No cleanup was authorized.",
  ],
  [
    "platform-permission",
    /\b(?:EACCES|EPERM|access is denied)\b/iu,
    "Verify the native host permissions for this exact path or operation.",
  ],
  [
    "host-quota",
    /\b(?:usage_limit_exceeded|usage limit reached)\b/iu,
    "Resume the same controller after capacity returns.",
  ],
] as const;

export const classifyFailure = (message: string) => {
  for (const [kind, pattern, next] of rules) {
    if (pattern.test(message)) {
      return { kind, next };
    }
  }
  return null;
};
